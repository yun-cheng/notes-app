package dev.notesapp.app

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performMouseInput
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.rightClick
import android.view.View
import android.view.WindowManager
import kotlin.math.roundToInt
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.rules.ActivityScenarioRule
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.CardLocation
import dev.notesapp.core.CardRecord
import dev.notesapp.core.CardType
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.LockedDisplay
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.ServerApi
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.VaultPin
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assume
import org.junit.Before
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog
import java.io.File
import java.io.FileOutputStream

private data class ScreenshotTarget(
    val model: AppModel,
    val fakeServer: FakeNotesHttpServer?,
    val personalVaultId: String,
    val lockedVaultId: String,
    val disguisedVaultId: String?,
    val sampleNoteId: String,
    val feedVaultId: String?,
    val sampleFeedPostId: String?,
    val liveDemo: Boolean,
)

private object AndroidScreenshotFixtures {
    const val FALLBACK_LOCKED_VAULT_ID = "v-diary-locked"
    const val FALLBACK_DISGUISED_VAULT_ID = "v-disguised-locked"
    const val FALLBACK_FEED_VAULT_ID = "v-taiwan-feeds"
    const val FALLBACK_FEED_POST_ID = "feed-demo-ptt-1"

    fun prepare(context: Context): ScreenshotTarget {
        val demoUrl = (System.getProperty("demoServerUrl") ?: "").trim()
        if (demoUrl.isNotEmpty()) {
            return prepareLiveDemo(context, demoUrl)
        }
        val fake = FakeNotesHttpServer().also { seedOfflineServer(it) }
        FeedInteractionsStore.init(context)
        val model = NotesUiTestEnv.createModel(context, fake)
        val sampleId = seedOfflineCards(model)
        return ScreenshotTarget(
            model = model,
            fakeServer = fake,
            personalVaultId = "vault-u-demo",
            lockedVaultId = FALLBACK_LOCKED_VAULT_ID,
            disguisedVaultId = FALLBACK_DISGUISED_VAULT_ID,
            sampleNoteId = sampleId,
            feedVaultId = FALLBACK_FEED_VAULT_ID,
            sampleFeedPostId = FALLBACK_FEED_POST_ID,
            liveDemo = false,
        )
    }

    private fun prepareLiveDemo(context: Context, demoUrl: String): ScreenshotTarget {
        TestKeyStoreProvider.ensureInstalled()
        val signedIn = NotesUiTestEnv.awaitMainIdle(20_000L) {
            ServerApi(demoUrl, null).demoSession(sam = false)
        }
        context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("session", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("drafts", Context.MODE_PRIVATE).edit().clear().commit()
        context.deleteDatabase("notes-${signedIn.info.user.id}.sqlite")

        Settings.init(context)
        Drafts.init(context)
        PlaceNames.init(context)
        Attachments.init(context)
        PhotoPeopleStore.init(context)
        TelegramLiveService.init(context)
        LinkPreviews.init(context)
        FeedInteractionsStore.init(context)

        val model = AppModel(context, demoUrl)
        model.setLiveActive(false)
        NotesUiTestEnv.waitUntil(15_000L) { model.phase != AppModel.Phase.loading }
        model.signedIn(signedIn.info, signedIn.token)
        NotesUiTestEnv.waitUntil(90_000L) {
            model.phase == AppModel.Phase.signedIn &&
                model.account?.id == signedIn.info.user.id &&
                model.sync != null &&
                model.loaded &&
                model.syncStatus.state == SyncEngine.State.idle &&
                model.cards.isNotEmpty()
        }
        NotesUiTestEnv.awaitMainIdle(15_000L) {
            model.refresh()
        }
        model.toast = null

        val personal = model.vaults.firstOrNull { it.name == "Personal" && it.lock != "pin" }
            ?: model.vaults.first { it.lock != "pin" }
        val locked = model.vaults.firstOrNull { it.name == "Diary" && it.lock == "pin" && it.locked_display?.style != "disguise" }
            ?: model.vaults.first { it.lock == "pin" && it.locked_display?.style != "disguise" }
        val disguised = model.vaults.firstOrNull { it.lock == "pin" && it.locked_display?.style == "disguise" }
        val sample = model.cards.firstOrNull { it.id == "demo-note-launch" && !it.deleted }
            ?: model.cards.first { it.vaultId == personal.id && !it.deleted && it.title.isNotBlank() }
        val feedVault = model.vaults.firstOrNull { it.name == "Taiwan Feeds" && it.isFeedSpace }
            ?: model.vaults.firstOrNull { it.isFeedSpace }
        val sampleFeedPost = feedVault?.let { fv ->
            model.cards.firstOrNull { it.vaultId == fv.id && !it.deleted && it.feed?.platform.equals("ptt", ignoreCase = true) }
                ?: model.cards.firstOrNull { it.vaultId == fv.id && !it.deleted && it.feed != null }
        }

        return ScreenshotTarget(
            model = model,
            fakeServer = null,
            personalVaultId = personal.id,
            lockedVaultId = locked.id,
            disguisedVaultId = disguised?.id,
            sampleNoteId = sample.id,
            feedVaultId = feedVault?.id,
            sampleFeedPostId = sampleFeedPost?.id,
            liveDemo = true,
        )
    }

    fun tearDown(target: ScreenshotTarget?) {
        target ?: return
        val fake = target.fakeServer
        if (fake != null) {
            NotesUiTestEnv.tearDown(target.model, fake)
        } else {
            runCatching { target.model.setLiveActive(false) }
            runCatching { NotesUiTestEnv.awaitMainIdle(2_000L) { target.model.sync?.stop() } }
            target.model.scope.cancel()
            runCatching { Shadows.shadowOf(Looper.getMainLooper()).idle() }
        }
    }

    private fun seedOfflineServer(server: FakeNotesHttpServer) {
        server.vaults.add(
            Vault(
                id = FALLBACK_LOCKED_VAULT_ID,
                name = "Diary",
                owner_id = server.account.id,
                lock = "pin",
                pin = VaultPin.hash("2468"),
                created_at = 2_000L,
            ),
        )
        server.vaults.add(
            Vault(
                id = FALLBACK_DISGUISED_VAULT_ID,
                name = "Private journal",
                owner_id = server.account.id,
                lock = "pin",
                pin = VaultPin.hash("1234"),
                locked_display = LockedDisplay(
                    style = "disguise",
                    name = "Reading list",
                    icon = "📚",
                    preview = "3 articles saved",
                ),
                created_at = 2_050L,
            ),
        )
        server.vaults.add(
            Vault(
                id = FALLBACK_FEED_VAULT_ID,
                name = "Taiwan Feeds",
                owner_id = server.account.id,
                created_at = 2_100L,
                chat = VaultChatSettings(
                    feed = SpaceFeedSettings(
                        enabled = true,
                        defaultMode = "for-you",
                        retentionDays = 14,
                        dcardBoards = listOf("tech_job", "relationship"),
                        sensitiveSources = listOf("dcard:relationship"),
                    ),
                ),
            ),
        )
        val now = System.currentTimeMillis()
        server.seq = 3L
        server.records["locked-entry-1"] = CardRecord(
            id = "locked-entry-1",
            vault_id = FALLBACK_LOCKED_VAULT_ID,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Private reflection","tags":[],"content":{"type":"doc"}}""",
        )
        server.records[FALLBACK_FEED_POST_ID] = CardRecord(
            id = FALLBACK_FEED_POST_ID,
            vault_id = FALLBACK_FEED_VAULT_ID,
            updated_at = now - 15 * 60_000L,
            deleted = false,
            seq = 2L,
            payload = jobj(
                "type" to j("note"),
                "title" to j("[心得] 2026 分散式系統與 AI 推論架構筆記"),
                "createdAt" to j(now - 15 * 60_000L),
                "tags" to jarr(emptyList()),
                "content" to Doc.fromText("重點整理：分散式快取與非同步管線設計\n1. 邊緣節點做短暫快取，大幅降低冷啟動延遲。\n2. 保留完整換行與色碼，閱讀長文更輕鬆。"),
                "feed" to CardFeedSource(
                    platform = "ptt",
                    pttBoard = "Soft_Job",
                    author = "sysdev",
                    url = "https://www.ptt.cc/bbs/Soft_Job/M.1766009001.A.D01.html",
                    pttPushLabel = "爆",
                    pttPushScore = 102,
                    pttCommentCount = 128,
                ).json,
            ).toString(),
        )
        server.records["feed-demo-dcard-1"] = CardRecord(
            id = "feed-demo-dcard-1",
            vault_id = FALLBACK_FEED_VAULT_ID,
            updated_at = now - 5 * 60_000L,
            deleted = false,
            seq = 3L,
            payload = jobj(
                "type" to j("note"),
                "title" to j("2026 系統架構面試心得與白板整理"),
                "createdAt" to j(now - 5 * 60_000L),
                "tags" to jarr(emptyList()),
                "content" to Doc.fromText("剛結束幾輪 Senior 系統設計面試，把高頻考題與白板架構圖整理給大家參考。"),
                "feed" to CardFeedSource(
                    platform = "dcard",
                    dcardForum = "tech_job",
                    dcardForumName = "科技業",
                    author = "國立臺灣大學",
                    dcardAuthorGender = "M",
                    url = "https://www.dcard.tw/f/tech_job/p/262990901",
                    dcardLikeCount = 186,
                    dcardCommentCount = 24,
                    dcardCollectionCount = 64,
                    dcardImpressions = 240_000,
                    dcardImpressionLabel = "24萬+次曝光",
                    dcardTopics = listOf("系統設計", "面試心得", "科技業"),
                ).json,
            ).toString(),
        )
    }

    private fun seedOfflineCards(model: AppModel): String {
        val today = DateKey.today()
        val tomorrow = DateKey.adding(1, today)
        val nextWeek = DateKey.adding(4, today)
        val mainVault = "vault-u-demo"

        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.note,
                        title = "Welcome to Notes",
                        content = Doc.fromText("A calm place for daily notes, checklists, links, and plans.\n\nReference guide: https://notes.example.org/roadmap"),
                        tags = listOf("work", "ideas"),
                    ),
                ),
                SaveOptions(vaultId = mainVault, location = CardLocation(35.6812, 139.7671, label = "Tokyo Station")),
            )
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.todo,
                        title = "Review quarterly launch checklist",
                        content = Doc.fromText("Confirm Android split APKs and cross-platform screenshot gallery."),
                        tags = listOf("work"),
                        due = today,
                        dueTime = "14:00",
                    ),
                ),
                SaveOptions(vaultId = mainVault),
            )
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.todo,
                        title = "Book Kyoto train tickets",
                        content = Doc.fromText("Morning Shinkansen window seat."),
                        tags = listOf("travel"),
                        due = tomorrow,
                    ),
                ),
                SaveOptions(vaultId = mainVault),
            )
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.todo,
                        title = "Pack camera lenses",
                        content = Doc.fromText("35mm + spare batteries"),
                        tags = listOf("travel"),
                        due = nextWeek,
                    ),
                ),
                SaveOptions(vaultId = mainVault),
            )
            val filesDoc = Doc.of(
                listOf(
                    jobj(
                        "type" to j("file"),
                        "attrs" to jobj("id" to j("demo-pdf-1"), "name" to j("launch-plan.pdf"), "mime" to j("application/pdf"), "size" to j(482_100L)),
                    ),
                    jobj(
                        "type" to j("file"),
                        "attrs" to jobj("id" to j("demo-zip-1"), "name" to j("design-assets.zip"), "mime" to j("application/zip"), "size" to j(1_240_000L)),
                    ),
                ),
            )
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Release attachments", content = filesDoc, tags = listOf("work"))),
                SaveOptions(vaultId = mainVault),
            )
            val photoDoc = Doc.of(
                listOf(
                    jobj(
                        "type" to j("photo"),
                        "attrs" to jobj("id" to j("demo-photo-1"), "width" to j(1200.0), "height" to j(900.0)),
                    ),
                ),
            )
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Golden hour walk", content = photoDoc, tags = listOf("travel"))),
                SaveOptions(vaultId = mainVault),
            )
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Old scratch draft", content = Doc.fromText("Moved to trash for preview"), tags = emptyList())),
                SaveOptions(vaultId = mainVault),
            )
            model.refresh()
        }

        val trashed = model.cards.first { it.title == "Old scratch draft" }
        NotesUiTestEnv.awaitMainIdle {
            model.trash(listOf(trashed.id))
            model.toast = null
            model.refresh()
        }
        return model.cards.first { it.title == "Welcome to Notes" }.id
    }

    private data class CaptureStep(
        val id: String,
        val settleTicks: Int,
        val fullPage: Boolean = false,
        val ready: (() -> Boolean)? = null,
        val navigate: () -> Unit,
    )

    fun captureAll(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        target: ScreenshotTarget,
        outRoot: File,
        variantPrefix: String,
    ) {
        val model = target.model
        val mainVault = target.personalVaultId
        val lockedVault = target.lockedVaultId
        val disguisedVaultId = target.disguisedVaultId
        val sampleNoteId = target.sampleNoteId
        val feedVaultId = target.feedVaultId
        val sampleFeedPostId = target.sampleFeedPostId

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        fun go(page: Page, settingsRoute: SettingsRoute? = null) {
            model.addingAccount = false
            model.openNewSpace = false
            model.openEntry = null
            model.commandPaletteOpen = false
            model.shortcutsOpen = false
            model.settingsRoute = settingsRoute
            model.page = page
        }

        val pages = buildList {
            add(CaptureStep("journal", if (target.liveDemo) 8 else 1) { go(Page.Journal(StreamFilter(vaultId = mainVault))) })
            add(CaptureStep("board", 2) { go(Page.Journal(StreamFilter(vaultId = mainVault, board = "state"))) })
            add(CaptureStep("today", 2) { go(Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.today, across = true))) })
            add(CaptureStep("upcoming", 2) { go(Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.upcoming, across = true))) })
            add(CaptureStep("reminders", 2) { go(Page.Reminders) })
            add(CaptureStep("calendar", 2) { go(Page.Calendar()) })
            add(CaptureStep("timeline", 2) { go(Page.Timeline()) })
            add(CaptureStep("photos", if (target.liveDemo) 10 else 1) { go(Page.Photos()) })
            add(CaptureStep("links", 2) { go(Page.Links()) })
            add(CaptureStep("files", 2) { go(Page.Files()) })
            add(CaptureStep("spaces", 2, fullPage = true) { go(Page.Vaults) })
            add(CaptureStep("new-space", 2, fullPage = false) { go(Page.Vaults); model.openNewSpace = true })
            add(CaptureStep("space-settings", 2, fullPage = true) { go(Page.SpaceSettings(mainVault)) })
            add(CaptureStep("space-settings-general", 2, fullPage = true) { go(Page.SpaceSettings(mainVault, SpaceSettingsSection.General)) })
            add(
                CaptureStep(
                    "space-settings-people",
                    if (target.liveDemo) 4 else 2,
                    fullPage = true,
                    ready = { composeRule.onAllNodesWithText("Share with someone", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() },
                ) { go(Page.SpaceSettings(mainVault, SpaceSettingsSection.People)) },
            )
            add(CaptureStep("space-settings-privacy", 2, fullPage = true) { go(Page.SpaceSettings(mainVault, SpaceSettingsSection.Privacy)) })
            add(CaptureStep("space-settings-preferences", 2, fullPage = true) { go(Page.SpaceSettings(mainVault, SpaceSettingsSection.Preferences)) })
            add(CaptureStep("tags", 2, fullPage = true) { go(Page.Tags) })
            add(CaptureStep("search", 2) { go(Page.Search) })
            add(CaptureStep("archive", 2) { go(Page.Journal(StreamFilter(archived = true, across = true))) })
            add(CaptureStep("templates", 2) { go(Page.Journal(StreamFilter(template = true, across = true))) })
            add(CaptureStep("trash", 2) { go(Page.Trash()) })
            add(CaptureStep("history", 2) { go(Page.History()) })
            add(CaptureStep("settings", 2, fullPage = true) { go(Page.Settings, null) })
            add(CaptureStep("settings-account", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Account) })
            add(CaptureStep("settings-features", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Features) })
            add(CaptureStep("settings-notifications", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Notifications) })
            add(CaptureStep("settings-appearance", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Appearance) })
            add(CaptureStep("settings-writing", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Writing) })
            add(CaptureStep("settings-stickers", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Stickers) })
            add(CaptureStep("settings-privacy", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Privacy) })
            add(CaptureStep("settings-data", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Data) })
            add(CaptureStep("settings-feedback", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Feedback) })
            if (feedVaultId != null) {
                // Capture `feed-space` and `feed-all-hub` before `feed-post-detail` with clean unread state so both Light and Dark themes render identical unread cards.
                add(
                    CaptureStep("feed-space", if (target.liveDemo) 6 else 2) {
                        model.clearReadFeedIds()
                        go(Page.Journal(StreamFilter(vaultId = feedVaultId, sort = StreamFilter.Sort.Newest)))
                    },
                )
                add(
                    CaptureStep("feed-all-hub", if (target.liveDemo) 6 else 2) {
                        model.clearReadFeedIds()
                        go(Page.Journal(StreamFilter(feeds = true, sort = StreamFilter.Sort.Newest)))
                    },
                )
                if (sampleFeedPostId != null) {
                    add(
                        CaptureStep("feed-post-detail", if (target.liveDemo) 6 else 2, fullPage = true) {
                            go(Page.FeedPost(sampleFeedPostId, feedVaultId))
                        },
                    )
                }
                add(
                    CaptureStep("feed-algorithm", if (target.liveDemo) 6 else 2, fullPage = true) {
                        go(Page.SpaceSettings(feedVaultId, SpaceSettingsSection.Algorithm))
                    },
                )
            }
            add(CaptureStep("locked-space", 2) { go(Page.Journal(StreamFilter(vaultId = lockedVault))) })
            if (disguisedVaultId != null) {
                add(CaptureStep("disguised-locked-space", 2) { go(Page.Journal(StreamFilter(vaultId = disguisedVaultId))) })
            }
            add(CaptureStep("sign-in", 2) { model.openNewSpace = false; model.openEntry = null; model.commandPaletteOpen = false; model.shortcutsOpen = false; model.settingsRoute = null; model.addingAccount = true })
        }

        val rawFilter = (System.getProperty("captureScreens") ?: "").trim()
        val wantedScreens: Set<String>? = rawFilter
            .split(',', ' ', '\n', '\t')
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .takeIf { it.isNotEmpty() }
            ?.toSet()
        fun want(id: String) = wantedScreens == null || id.lowercase() in wantedScreens
        if (listOf("feed-space", "feed-all-hub", "feed-post-detail", "feed-algorithm").any(::want)) {
            assertTrue("Expected seeded Feed Space fixture (Taiwan Feeds) for requested Feed screenshots", feedVaultId != null)
        }
        if (want("feed-post-detail")) {
            assertTrue("Expected seeded Feed post fixture for feed-post-detail screenshot", sampleFeedPostId != null)
        }
        if (want("disguised-locked-space")) {
            assertTrue("Expected seeded disguised PIN-locked space fixture (locked_display.style == disguise) for disguised-locked-space screenshot", disguisedVaultId != null)
        }

        for (theme in listOf("light", "dark")) {
            composeRule.runOnIdle { Settings.themeAs(theme) }
            composeRule.waitForIdle()
            val variantDir = File(outRoot, "$variantPrefix-$theme").apply { mkdirs() }
            for (step in pages) {
                if (!want(step.id)) continue
                composeRule.runOnIdle {
                    model.toast = null
                    step.navigate()
                }
                pumpAndSettle(composeRule, step.settleTicks)
                step.ready?.let { isReady ->
                    NotesUiTestEnv.waitUntilUi(composeRule, 10_000L) { isReady() }
                    pumpAndSettle(composeRule, 1)
                }
                composeRule.runOnIdle { model.toast = null }
                composeRule.waitForIdle()
                val bmp = if (step.fullPage) {
                    captureFullPage(composeRule)
                } else {
                    renderActivity(composeRule, includeDialog = false)
                }
                savePng(bmp, File(variantDir, "${step.id}.png"))
            }

            // Capture EntrySheet (rendered in a Dialog over Personal Journal).
            if (want("entry-sheet")) {
                composeRule.runOnIdle {
                    model.toast = null
                    model.addingAccount = false
                    model.openNewSpace = false
                    model.settingsRoute = null
                    model.page = Page.Journal(StreamFilter(vaultId = mainVault))
                    model.openEntry = sampleNoteId
                }
                NotesUiTestEnv.waitUntilUi(composeRule) {
                    runCatching { composeRule.onNode(isDialog()).assertExists(); true }.getOrDefault(false)
                }
                pumpAndSettle(composeRule, if (target.liveDemo) 8 else 2)
                savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "entry-sheet.png"))
                composeRule.runOnIdle { model.openEntry = null }
                composeRule.waitForIdle()
            }

            // Feature / interaction captures (menus, pickers, active search results).
            captureFeatures(composeRule, model, mainVault, sampleNoteId, variantDir, if (target.liveDemo) 4 else 2, target.liveDemo, ::want)
        }
    }

    @OptIn(ExperimentalTestApi::class)
    private fun captureFeatures(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        model: AppModel,
        personalVaultId: String,
        sampleNoteId: String,
        variantDir: File,
        settleTicks: Int,
        liveDemo: Boolean,
        want: (String) -> Boolean,
    ) {
        fun navigateClean(page: Page, settingsRoute: SettingsRoute? = null, bounce: Boolean = false) {
            fun resetAndGo(target: Page, route: SettingsRoute?) {
                composeRule.runOnIdle {
                    model.toast = null
                    model.addingAccount = false
                    model.openNewSpace = false
                    model.openEntry = null
                    model.commandPaletteOpen = false
                    model.shortcutsOpen = false
                    model.panel = null
                    model.replyingTo = null
                    model.settingsRoute = route
                    model.page = target
                }
            }
            if (bounce) {
                resetAndGo(Page.Vaults, null)
                pumpAndSettle(composeRule, 1)
            }
            resetAndGo(page, settingsRoute)
        }

        fun resetToJournal() {
            // Bounce through Vaults so JournalView's local remember states (open menus/sheets/pickers) reset cleanly.
            navigateClean(Page.Journal(StreamFilter(vaultId = personalVaultId)), bounce = true)
            pumpAndSettle(composeRule, settleTicks)
        }

        fun rightClickMiddleBubble(): Pair<Int, Int> {
            val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            assertTrue("Expected visible journal bubbles to right-click", bubbles.isNotEmpty())
            val idx = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
            composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx]
                .performMouseInput { rightClick(Offset(16f, 16f)) }
            return idx to bubbles.size
        }

        if (want("feature-context-menu")) {
            resetToJournal()
            rightClickMiddleBubble()
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-context-menu.png"))
        }

        if (want("feature-context-menu-more")) {
            resetToJournal()
            rightClickMiddleBubble()
            pumpAndSettle(composeRule, 2)
            composeRule.onNodeWithText("More…", useUnmergedTree = true).also { runCatching { it.performScrollTo() } }.performClick()
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-context-menu-more.png"))
        }

        if (want("feature-space-menu")) {
            resetToJournal()
            val personalName = model.vault(personalVaultId)?.name ?: "Personal"
            composeRule.onNodeWithContentDescription("More in $personalName", useUnmergedTree = true).performClick()
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-space-menu.png"))
        }

        if (want("feature-multi-select")) {
            resetToJournal()
            val (idx1, total) = rightClickMiddleBubble()
            pumpAndSettle(composeRule, 2)
            composeRule.onNodeWithText("Select", useUnmergedTree = true).performClick()
            pumpAndSettle(composeRule, 2)
            if (total > 1) {
                val idx2 = if (idx1 > 0) idx1 - 1 else 1
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx2].performClick()
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-multi-select.png"))
        }

        if (want("feature-reply-composer")) {
            resetToJournal()
            val sampleCard = model.cards.firstOrNull { it.vaultId == personalVaultId && !it.deleted && !it.archived && it.isEntry && it.title.isNotBlank() }
                ?: model.cards.firstOrNull { it.vaultId == personalVaultId && !it.deleted && it.isEntry }
            if (sampleCard != null) {
                composeRule.runOnIdle { model.startReply(sampleCard) }
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-reply-composer.png"))
            composeRule.runOnIdle { model.replyingTo = null }
        }

        if (want("feature-date-picker")) {
            resetToJournal()
            composeRule.onNodeWithText("Date", useUnmergedTree = true).performClick()
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-date-picker.png"))
        }

        // Place Picker uses native MapLibre (same as `map`), so it's captured on the real Android Emulator instead of Robolectric JVM.
        val todoId = model.cards.firstOrNull { it.vaultId == personalVaultId && it.type == CardType.todo && !it.deleted && !it.archived }?.id
            ?: sampleNoteId
        val panelSteps = listOf(
            PanelStep("feature-due-date-picker", EntryPanel.Due(todoId)),
            PanelStep("feature-tag-picker", EntryPanel.Tags(sampleNoteId)),
            PanelStep("feature-share-dialog", EntryPanel.Share(sampleNoteId)),
            PanelStep("feature-entry-history", EntryPanel.History(sampleNoteId)),
        ).filter { want(it.id) }
        if (panelSteps.isNotEmpty()) {
            resetToJournal()
            for (step in panelSteps) {
                composeRule.runOnIdle { model.panel = step.panel }
                pumpAndSettle(composeRule, 2)
                savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "${step.id}.png"))
                composeRule.runOnIdle { model.panel = null }
                pumpAndSettle(composeRule, 1)
            }
        }

        if (want("feature-media-viewer") || want("feature-photo-info") || want("feature-photo-editor")) {
            navigateClean(Page.Photos(), bounce = true)
            pumpAndSettle(composeRule, settleTicks)
            composeRule.onAllNodesWithTag("photo-tile", useUnmergedTree = true)[0].performClick()
            pumpAndSettle(composeRule, if (settleTicks > 2) 6 else 2)
            if (want("feature-media-viewer")) {
                savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-media-viewer.png"))
            }
            if (want("feature-photo-info")) {
                composeRule.onNodeWithContentDescription("Details", useUnmergedTree = true).performClick()
                pumpAndSettle(composeRule, 2)
                savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-photo-info.png"))
                composeRule.onNodeWithText("Done", useUnmergedTree = true).performClick()
                pumpAndSettle(composeRule, 1)
            }
            if (want("feature-photo-editor")) {
                composeRule.onNodeWithContentDescription("Edit photo", useUnmergedTree = true).performClick()
                pumpAndSettle(composeRule, 2)
                savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-photo-editor.png"))
            }
            navigateClean(Page.Vaults)
            pumpAndSettle(composeRule, 1)
        }

        if (want("feature-shared-space")) {
            val sharedVault = model.vaults.firstOrNull { it.name == "Family" && it.lock != "pin" }
                ?: model.vaults.firstOrNull { (it.members ?: 1) > 1 && it.lock != "pin" }
            // The offline fixture has no shared space; the live demo must, so a missing one is a failure there.
            check(sharedVault != null || !liveDemo) { "Expected shared demo space (Family) for feature-shared-space" }
            navigateClean(Page.Journal(StreamFilter(vaultId = sharedVault?.id ?: personalVaultId)), bounce = true)
            pumpAndSettle(composeRule, settleTicks)
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-shared-space.png"))
        }

        if (want("feature-editor-formatting")) {
            resetToJournal()
            composeRule.runOnIdle { model.openEntry = sampleNoteId }
            pumpAndSettle(composeRule, 2)
            composeRule.onNodeWithText("Aa", useUnmergedTree = true).performClick()
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-editor-formatting.png"))
            composeRule.runOnIdle { model.openEntry = null }
        }

        if (want("feature-reactions")) {
            resetToJournal()
            val buttons = composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true).fetchSemanticsNodes()
            assertTrue("Expected at least one reaction-add button", buttons.isNotEmpty())
            composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true)[buttons.lastIndex].performClick()
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-reactions.png"))
        }

        // Pause Compose auto-advance around Material3 AlertDialogs on Robolectric so continuous dialog
        // focus/cursor/measure ticks (e.g. search TextFields in Forward/Sticker dialogs) don't trip
        // Espresso's 60s waitForIdle timeout.
        fun captureAlertDialog(fileName: String, openDialog: () -> Unit, dismissDialog: () -> Unit) {
            composeRule.mainClock.autoAdvance = false
            try {
                openDialog()
                repeat(4) {
                    composeRule.mainClock.advanceTimeBy(64L)
                    runCatching { Shadows.shadowOf(Looper.getMainLooper()).idle() }
                }
                savePng(renderActivity(composeRule, includeDialog = true, useUiThread = true), File(variantDir, fileName))
                composeRule.runOnUiThread(dismissDialog)
                repeat(2) {
                    composeRule.mainClock.advanceTimeBy(64L)
                    runCatching { Shadows.shadowOf(Looper.getMainLooper()).idle() }
                }
            } finally {
                composeRule.mainClock.autoAdvance = true
            }
        }

        if (want("feature-forward-picker")) {
            resetToJournal()
            rightClickMiddleBubble()
            pumpAndSettle(composeRule, 2)
            captureAlertDialog(
                fileName = "feature-forward-picker.png",
                openDialog = { composeRule.onNodeWithText("Forward to…", useUnmergedTree = true).performClick() },
                dismissDialog = { model.page = Page.Vaults },
            )
        }

        if (want("feature-sticker-maker")) {
            navigateClean(Page.Settings, settingsRoute = SettingsRoute.Stickers, bounce = true)
            pumpAndSettle(composeRule, 2)
            val nodes = composeRule.onAllNodesWithText("Make a sticker", useUnmergedTree = true).fetchSemanticsNodes()
            assertTrue("Expected 'Make a sticker' button in Stickers settings", nodes.isNotEmpty())
            captureAlertDialog(
                fileName = "feature-sticker-maker.png",
                openDialog = { composeRule.onAllNodesWithText("Make a sticker", useUnmergedTree = true)[nodes.lastIndex].performClick() },
                dismissDialog = {
                    model.settingsRoute = null
                    model.page = Page.Vaults
                },
            )
        }

        if (want("feature-settings-history")) {
            navigateClean(Page.History(), bounce = true)
            pumpAndSettle(composeRule, 2)
            composeRule.onNodeWithText("Settings", useUnmergedTree = true).performClick()
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-settings-history.png"))
            navigateClean(Page.Vaults)
        }

        if (want("feature-sticker-picker")) {
            resetToJournal()
            composeRule.onNodeWithContentDescription("Emoji & stickers", useUnmergedTree = true).performClick()
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-sticker-picker.png"))
        }

        if (want("feature-composer-add")) {
            resetToJournal()
            composeRule.onNodeWithContentDescription("Add", useUnmergedTree = true).performClick()
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-composer-add.png"))
        }

        if (want("feature-command-palette")) {
            resetToJournal()
            captureAlertDialog(
                fileName = "feature-command-palette.png",
                openDialog = { composeRule.runOnUiThread { model.commandPaletteOpen = true } },
                dismissDialog = { model.commandPaletteOpen = false },
            )
        }

        if (want("feature-search-results")) {
            navigateClean(Page.Search, bounce = true)
            pumpAndSettle(composeRule, 2)
            composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0].performTextInput("plan")
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-search-results.png"))
            navigateClean(Page.Vaults)
        }
    }

    private val verticalScrollMatcher = SemanticsMatcher("verticalScrollable") { node ->
        node.config.contains(SemanticsProperties.VerticalScrollAxisRange) &&
            node.config.contains(SemanticsActions.ScrollBy)
    }

    private fun findDetailScrollNode(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        screenWidthPx: Int,
    ): SemanticsNode? {
        val nodes = runCatching {
            composeRule.onAllNodes(verticalScrollMatcher, useUnmergedTree = true).fetchSemanticsNodes()
        }.getOrDefault(emptyList())
        // On wide/tablet screens (>= 840dp) the persistent 280dp left Sidebar is also vertically scrollable;
        // exclude it so short detail pages like Settings -> Feedback never scroll the sidebar.
        val wideScreenDp = 840f
        val minDetailLeftDp = 240f
        val density = composeRule.activity.resources.displayMetrics.density
        val isWide = density > 0f && (screenWidthPx / density) >= wideScreenDp && !Settings.sidebarHidden
        val minDetailLeftPx = if (isWide) minDetailLeftDp * density else Float.NEGATIVE_INFINITY
        return nodes
            .filter { node ->
                val range = node.config[SemanticsProperties.VerticalScrollAxisRange]
                range.maxValue() > 12f && node.boundsInWindow.height > 80f && node.boundsInWindow.left >= minDetailLeftPx
            }
            .maxWithOrNull(
                compareBy<SemanticsNode> { it.boundsInWindow.right }
                    .thenBy { it.boundsInWindow.width * it.boundsInWindow.height },
            )
    }

    private fun captureFullPage(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
    ): Bitmap {
        val first = renderActivity(composeRule, includeDialog = false)
        val initialNode = findDetailScrollNode(composeRule, first.width) ?: return first
        val w = first.width
        val h = first.height
        val bounds = initialNode.boundsInWindow
        val scrollTop = bounds.top.roundToInt().coerceIn(0, h - 1)
        val scrollBottom = bounds.bottom.roundToInt().coerceIn(scrollTop + 1, h)
        val scrollLeft = bounds.left.roundToInt().coerceIn(0, w - 1)
        val viewportH = scrollBottom - scrollTop
        if (viewportH < 80) return first

        val maxExtraPx = (viewportH * 4).coerceAtMost(4_800)
        val strips = mutableListOf<Bitmap>()
        var cur = initialNode.config[SemanticsProperties.VerticalScrollAxisRange].value()
        var totalExtraPx = 0
        val sidebarFillColor = if (scrollLeft > 8) {
            first.getPixel((scrollLeft / 2).coerceIn(0, w - 1), (scrollBottom - 4).coerceIn(0, h - 1))
        } else {
            0
        }

        for (stepIdx in 0 until 8) {
            val node = findDetailScrollNode(composeRule, w) ?: break
            val range = node.config[SemanticsProperties.VerticalScrollAxisRange]
            val max = range.maxValue()
            val remaining = (max - cur).coerceAtMost((maxExtraPx - totalExtraPx).toFloat())
            if (remaining <= 4f) break
            val stepPx = minOf(viewportH * 0.85f, remaining)
            var scrolled = false
            composeRule.runOnIdle {
                scrolled = node.config[SemanticsActions.ScrollBy].action?.invoke(0f, stepPx) == true
            }
            if (!scrolled) break
            pumpAndSettle(composeRule, 1)
            val afterNode = findDetailScrollNode(composeRule, w) ?: break
            val newCur = afterNode.config[SemanticsProperties.VerticalScrollAxisRange].value()
            val delta = (newCur - cur).roundToInt()
            if (delta <= 2) break

            val next = renderActivity(composeRule, includeDialog = false)
            val stripTop = (scrollBottom - delta).coerceAtLeast(scrollTop)
            val stripH = (scrollBottom - stripTop).coerceAtLeast(1)
            val strip = Bitmap.createBitmap(w, stripH, Bitmap.Config.ARGB_8888)
            val c = Canvas(strip)
            if (scrollLeft > 0) {
                val p = Paint().apply { color = sidebarFillColor }
                c.drawRect(0f, 0f, scrollLeft.toFloat(), stripH.toFloat(), p)
                c.drawBitmap(next, Rect(scrollLeft, stripTop, w, scrollBottom), Rect(scrollLeft, 0, w, stripH), null)
            } else {
                c.drawBitmap(next, Rect(0, stripTop, w, scrollBottom), Rect(0, 0, w, stripH), null)
            }
            next.recycle()
            strips.add(strip)
            cur = newCur
            totalExtraPx += stripH
            if (totalExtraPx >= maxExtraPx) break
        }

        if (strips.isEmpty()) return first
        val bottomFooterH = (h - scrollBottom).coerceAtLeast(0)
        val stitched = Bitmap.createBitmap(w, scrollBottom + totalExtraPx + bottomFooterH, Bitmap.Config.ARGB_8888)
        val out = Canvas(stitched)
        out.drawBitmap(first, Rect(0, 0, w, scrollBottom), Rect(0, 0, w, scrollBottom), null)
        var y = scrollBottom
        for (strip in strips) {
            out.drawBitmap(strip, 0f, y.toFloat(), null)
            y += strip.height
            strip.recycle()
        }
        if (bottomFooterH > 0) {
            out.drawBitmap(first, Rect(0, scrollBottom, w, h), Rect(0, y, w, y + bottomFooterH), null)
        }
        first.recycle()
        return stitched
    }

    private fun pumpAndSettle(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        ticks: Int,
    ) {
        composeRule.waitForIdle()
        repeat(ticks) {
            Thread.sleep(150L)
            runCatching { Shadows.shadowOf(Looper.getMainLooper()).idle() }
            composeRule.waitForIdle()
        }
    }

    private fun renderActivity(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        includeDialog: Boolean,
        useUiThread: Boolean = false,
    ): Bitmap {
        lateinit var bitmap: Bitmap
        val draw: () -> Unit = {
            val root = composeRule.activity.window.decorView
            val w = root.width.coerceAtLeast(1)
            val h = root.height.coerceAtLeast(1)
            bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bitmap)
            root.draw(canvas)
            if (includeDialog) {
                val drawn = mutableSetOf<View>(root)
                // Draw any Popup / DropdownMenu / Dialog root views registered with WindowManagerGlobal.
                runCatching {
                    val wmgClass = Class.forName("android.view.WindowManagerGlobal")
                    val instance = wmgClass.getMethod("getInstance").invoke(null)
                    val viewsField = wmgClass.getDeclaredField("mViews").apply { isAccessible = true }
                    @Suppress("UNCHECKED_CAST")
                    val views = (viewsField.get(instance) as? List<View>).orEmpty()
                    val rootLoc = IntArray(2).also { root.getLocationOnScreen(it) }
                    for (v in views) {
                        if (v in drawn || v.visibility != View.VISIBLE || v.width <= 0 || v.height <= 0) continue
                        drawn.add(v)
                        val loc = IntArray(2).also { v.getLocationOnScreen(it) }
                        val lp = v.layoutParams as? WindowManager.LayoutParams
                        val dx = (loc[0] - rootLoc[0]).takeIf { it != 0 || lp == null } ?: (lp?.x ?: 0)
                        val dy = (loc[1] - rootLoc[1]).takeIf { it != 0 || lp == null } ?: (lp?.y ?: 0)
                        canvas.save()
                        canvas.translate(dx.toFloat(), dy.toFloat())
                        v.draw(canvas)
                        canvas.restore()
                    }
                }
                val dialog = ShadowDialog.getLatestDialog()
                val dialogView = dialog?.window?.decorView
                if (dialog != null && dialog.isShowing && dialogView != null && dialogView !in drawn) {
                    dialogView.draw(canvas)
                }
            }
        }
        if (useUiThread) composeRule.runOnUiThread(draw) else composeRule.runOnIdle(draw)
        return bitmap
    }

    private fun savePng(bitmap: Bitmap, file: File) {
        FileOutputStream(file).use { out ->
            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) { "PNG encode failed for ${file.name}" }
        }
        bitmap.recycle()
    }

    private data class PanelStep(val id: String, val panel: EntryPanel)
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], application = Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class PhoneScreenshotCaptureTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var context: Context
    private var target: ScreenshotTarget? = null

    @Before
    fun setUp() {
        val dir = (System.getProperty("captureScreenshotsDir") ?: "").trim()
        Assume.assumeTrue("Skipping screenshot capture unless -DcaptureScreenshotsDir is set", dir.isNotEmpty())
        context = ApplicationProvider.getApplicationContext()
        Updates.resetForTest()
        target = AndroidScreenshotFixtures.prepare(context)
    }

    @After
    fun tearDown() {
        Updates.resetForTest()
        AndroidScreenshotFixtures.tearDown(target)
        target = null
    }

    @Test
    fun capturePhoneLightAndDark() {
        val outRoot = File(System.getProperty("captureScreenshotsDir") ?: return)
        val t = target ?: return
        AndroidScreenshotFixtures.captureAll(composeRule, t, outRoot, "android-jvm-phone")
    }
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], application = Application::class, qualifiers = "w900dp-h1200dp-mdpi")
class TabletScreenshotCaptureTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var context: Context
    private var target: ScreenshotTarget? = null

    @Before
    fun setUp() {
        val dir = (System.getProperty("captureScreenshotsDir") ?: "").trim()
        Assume.assumeTrue("Skipping screenshot capture unless -DcaptureScreenshotsDir is set", dir.isNotEmpty())
        context = ApplicationProvider.getApplicationContext()
        Updates.resetForTest()
        target = AndroidScreenshotFixtures.prepare(context)
    }

    @After
    fun tearDown() {
        Updates.resetForTest()
        AndroidScreenshotFixtures.tearDown(target)
        target = null
    }

    @Test
    fun captureTabletLightAndDark() {
        val outRoot = File(System.getProperty("captureScreenshotsDir") ?: return)
        val t = target ?: return
        AndroidScreenshotFixtures.captureAll(composeRule, t, outRoot, "android-jvm-tablet")
    }
}
