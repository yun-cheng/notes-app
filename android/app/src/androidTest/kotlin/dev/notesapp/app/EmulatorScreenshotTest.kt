package dev.notesapp.app

import android.app.UiAutomation
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Log
import android.view.WindowInsets
import android.view.inputmethod.InputMethodManager
import android.view.inspector.WindowInspector
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isPopup
import androidx.compose.ui.test.onFirst
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performMouseInput
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.rightClick
import androidx.compose.ui.test.swipeDown
import kotlin.math.roundToInt
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.notesapp.core.Account
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.CardLocation
import dev.notesapp.core.CardRecord
import dev.notesapp.core.CardType
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.LockedDisplay
import dev.notesapp.core.PullResponse
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.ServerApi
import dev.notesapp.core.SessionInfo
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.VaultMember
import dev.notesapp.core.VaultPeople
import dev.notesapp.core.VaultPin
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.obj
import dev.notesapp.core.parseJson
import dev.notesapp.core.str
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * Real-emulator screenshot suite capturing every canonical page (including live MapLibre MapPage
 * and Dialog-backed EntrySheet) in Light and Dark themes on Phone or Tablet AVDs.
 *
 * When `-Pandroid.testInstrumentationRunnerArguments.demoServerUrl=http://127.0.0.1:5191` is
 * supplied (with `adb reverse tcp:5191 tcp:5191`), connects to the exact same seeded `npm run demo`
 * backend used by Web and Android Fast JVM so all platforms render identical spaces, notes, photos,
 * files, and locked Diary. Otherwise falls back to an embedded loopback server.
 *
 * Guarded by `-Pandroid.testInstrumentationRunnerArguments.captureScreenshots=true` so regular
 * `:app:connectedDebugAndroidTest` E2E runs stay fast.
 */
@RunWith(AndroidJUnit4::class)
class EmulatorScreenshotTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var context: Context
    private var server: ScreenshotLoopbackServer? = null
    private var model: AppModel? = null

    @Before
    fun setUp() {
        val args = InstrumentationRegistry.getArguments()
        val enabled = args.getString("captureScreenshots", "false").equals("true", ignoreCase = true)
        Assume.assumeTrue("Skipping EmulatorScreenshotTest unless captureScreenshots=true", enabled)
        context = ApplicationProvider.getApplicationContext()
        context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("session", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("drafts", Context.MODE_PRIVATE).edit().clear().commit()
        Updates.resetForTest()
    }

    @After
    fun tearDown() {
        model?.let { m ->
            runCatching { m.setLiveActive(false) }
            runCatching { runBlocking { m.sync?.stop() } }
            m.scope.cancel()
        }
        server?.close()
        server = null
        Updates.resetForTest()
    }

    @Test
    fun captureAllEmulatorScreensLightAndDark() {
        val args = InstrumentationRegistry.getArguments()
        val variantPrefix = args.getString("variantPrefix", "android-emu-phone")!!
        val demoUrl = args.getString("demoServerUrl", "")?.trim().orEmpty()

        val m: AppModel
        val mainVault: String
        val lockedVaultId: String
        val disguisedVaultId: String?
        val sampleNoteId: String
        val feedVaultId: String?
        val sampleFeedPostId: String?
        val liveDemo = demoUrl.isNotEmpty()

        if (liveDemo) {
            val signedIn = runBlocking { ServerApi(demoUrl, null).demoSession(sam = false) }
            context.deleteDatabase("notes-${signedIn.info.user.id}.sqlite")
            initSingletons()

            m = AppModel(context, demoUrl)
            model = m
            m.setLiveActive(false)
            waitUntil(15_000L) { m.phase != AppModel.Phase.loading }
            m.signedIn(signedIn.info, signedIn.token)
            waitUntil(90_000L, {
                "demo sync did not settle (phase=${m.phase}, account=${m.account?.id}, loaded=${m.loaded}, sync=${m.syncStatus}, cards=${m.cards.size}, vaults=${m.vaults.size})"
            }) {
                m.phase == AppModel.Phase.signedIn &&
                    m.account?.id == signedIn.info.user.id &&
                    m.sync != null &&
                    m.loaded &&
                    m.syncStatus.state == SyncEngine.State.idle &&
                    m.cards.isNotEmpty()
            }
            runBlocking { m.refresh() }
            m.toast = null

            val personal = m.vaults.firstOrNull { it.name == "Personal" && it.lock != "pin" }
                ?: m.vaults.first { it.lock != "pin" }
            val locked = m.vaults.firstOrNull { it.name == "Diary" && it.lock == "pin" && it.locked_display?.style != "disguise" }
                ?: m.vaults.first { it.lock == "pin" && it.locked_display?.style != "disguise" }
            val disguised = m.vaults.firstOrNull { it.lock == "pin" && it.locked_display?.style == "disguise" }
            val sample = m.cards.firstOrNull { it.id == "demo-note-launch" && !it.deleted }
                ?: m.cards.first { it.vaultId == personal.id && !it.deleted && it.title.isNotBlank() }
            val feedVault = m.vaults.firstOrNull { it.name == "Taiwan Feeds" && it.isFeedSpace }
                ?: m.vaults.firstOrNull { it.isFeedSpace }
            val sampleFeedPost = feedVault?.let { fv ->
                m.cards.firstOrNull { it.vaultId == fv.id && !it.deleted && it.feed?.platform.equals("ptt", ignoreCase = true) }
                    ?: m.cards.firstOrNull { it.vaultId == fv.id && !it.deleted && it.feed != null }
            }

            mainVault = personal.id
            lockedVaultId = locked.id
            disguisedVaultId = disguised?.id
            sampleNoteId = sample.id
            feedVaultId = feedVault?.id
            sampleFeedPostId = sampleFeedPost?.id
        } else {
            val srv = ScreenshotLoopbackServer().also { server = it }
            context.deleteDatabase("notes-u-shot.sqlite")
            initSingletons()

            m = AppModel(context, srv.baseUrl)
            model = m
            m.setLiveActive(false)
            waitUntil(15_000L) { m.phase != AppModel.Phase.loading }
            m.signedIn(SessionInfo(user = srv.account, vaults = srv.vaults.toList()), token = "shot-token")
            waitUntil(15_000L) {
                m.phase == AppModel.Phase.signedIn &&
                    m.account?.id == srv.account.id &&
                    m.sync != null &&
                    m.loaded &&
                    m.syncStatus.state != SyncEngine.State.syncing
            }

            mainVault = "vault-u-shot"
            lockedVaultId = srv.lockedVaultId
            disguisedVaultId = srv.disguisedVaultId
            sampleNoteId = seedOfflineFallback(m, mainVault)
            feedVaultId = srv.feedVaultId
            sampleFeedPostId = srv.feedPostId
        }

        Log.i("EmuShots", "Mounting Root (liveDemo=$liveDemo, cards=${m.cards.size}, vaults=${m.vaults.size})")
        // Mirror MainActivity's edge-to-edge setup so emulator screenshots render behind system bars & tablet taskbar.
        composeRule.runOnUiThread { composeRule.activity.enableEdgeToEdge() }
        // Start directly on Personal so WideFrame never races an initial `mixesSpaces` redirect during first steps.
        m.page = Page.Journal(StreamFilter(vaultId = mainVault))
        composeRule.mainClock.autoAdvance = false
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }
        pumpFrames(600L)

        val outRoot = args.getString("additionalTestOutputDir")?.takeIf { it.isNotBlank() }?.let(::File)
            ?: context.getExternalFilesDir("screenshots")
            ?: File(context.cacheDir, "screenshots")
        outRoot.mkdirs()

        val photoSettleMs = if (liveDemo) 1_500L else 500L
        fun go(page: Page, settingsRoute: SettingsRoute? = null) {
            m.addingAccount = false
            m.openNewSpace = false
            m.openEntry = null
            m.commandPaletteOpen = false
            m.shortcutsOpen = false
            m.settingsRoute = settingsRoute
            m.page = page
        }

        val pages = buildList {
            add(CaptureStep("journal", photoSettleMs) { go(Page.Journal(StreamFilter(vaultId = mainVault))) })
            add(
                CaptureStep(
                    "board",
                    800L,
                    ready = { composeRule.onAllNodesWithTag("board-column-open", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() },
                ) { go(Page.Journal(StreamFilter(vaultId = mainVault, board = "state"))) },
            )
            add(CaptureStep("today", 600L) { go(Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.today, across = true))) })
            add(CaptureStep("upcoming", 600L) { go(Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.upcoming, across = true))) })
            add(CaptureStep("reminders", 600L) { go(Page.Reminders) })
            add(CaptureStep("calendar", 600L) { go(Page.Calendar()) })
            add(CaptureStep("timeline", 600L) { go(Page.Timeline()) })
            add(CaptureStep("photos", if (liveDemo) 1_800L else 600L) { go(Page.Photos()) })
            add(CaptureStep("links", 600L) { go(Page.Links()) })
            add(CaptureStep("files", 600L) { go(Page.Files()) })
            add(CaptureStep("map", 5_000L) { go(Page.Map()) })
            add(CaptureStep("spaces", 600L, fullPage = true) { go(Page.Vaults) })
            add(CaptureStep("new-space", 600L, fullPage = false) { go(Page.Vaults); m.openNewSpace = true })
            add(CaptureStep("space-settings", 600L, fullPage = true) { go(Page.SpaceSettings(mainVault)) })
            add(CaptureStep("space-settings-general", 600L, fullPage = true) { go(Page.SpaceSettings(mainVault, SpaceSettingsSection.General)) })
            add(
                CaptureStep(
                    "space-settings-people",
                    if (liveDemo) 1_000L else 600L,
                    fullPage = true,
                    ready = { composeRule.onAllNodesWithText("Share with someone", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() },
                ) { go(Page.SpaceSettings(mainVault, SpaceSettingsSection.People)) },
            )
            add(CaptureStep("space-settings-privacy", 600L, fullPage = true) { go(Page.SpaceSettings(mainVault, SpaceSettingsSection.Privacy)) })
            add(CaptureStep("space-settings-preferences", 600L, fullPage = true) { go(Page.SpaceSettings(mainVault, SpaceSettingsSection.Preferences)) })
            add(CaptureStep("tags", 600L, fullPage = true) { go(Page.Tags) })
            add(CaptureStep("search", 600L) { go(Page.Search) })
            add(CaptureStep("archive", 600L) { go(Page.Journal(StreamFilter(archived = true, across = true))) })
            add(CaptureStep("templates", 600L) { go(Page.Journal(StreamFilter(template = true, across = true))) })
            add(CaptureStep("trash", 600L) { go(Page.Trash()) })
            add(CaptureStep("history", 600L) { go(Page.History()) })
            add(CaptureStep("settings", 600L, fullPage = true) { go(Page.Settings, null) })
            add(CaptureStep("settings-account", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Account) })
            add(CaptureStep("settings-features", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Features) })
            add(CaptureStep("settings-notifications", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Notifications) })
            add(CaptureStep("settings-appearance", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Appearance) })
            add(CaptureStep("settings-writing", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Writing) })
            add(CaptureStep("settings-stickers", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Stickers) })
            add(CaptureStep("settings-privacy", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Privacy) })
            add(CaptureStep("settings-data", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Data) })
            add(CaptureStep("settings-feedback", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Feedback) })
            if (feedVaultId != null) {
                add(
                    CaptureStep("feed-space", if (liveDemo) 1_200L else 600L) {
                        m.clearReadFeedIds()
                        go(Page.Journal(StreamFilter(vaultId = feedVaultId, sort = StreamFilter.Sort.Newest)))
                    },
                )
                add(
                    CaptureStep("feed-all-hub", if (liveDemo) 1_200L else 600L) {
                        m.clearReadFeedIds()
                        go(Page.Journal(StreamFilter(feeds = true, sort = StreamFilter.Sort.Newest)))
                    },
                )
                if (sampleFeedPostId != null) {
                    add(
                        CaptureStep("feed-post-detail", if (liveDemo) 1_400L else 700L, fullPage = true) {
                            go(Page.FeedPost(sampleFeedPostId, feedVaultId))
                        },
                    )
                }
                add(
                    CaptureStep("feed-algorithm", if (liveDemo) 1_000L else 600L, fullPage = true) {
                        go(Page.SpaceSettings(feedVaultId, SpaceSettingsSection.Algorithm))
                    },
                )
            }
            add(CaptureStep("locked-space", 600L) { go(Page.Journal(StreamFilter(vaultId = lockedVaultId))) })
            if (disguisedVaultId != null) {
                add(CaptureStep("disguised-locked-space", 600L) { go(Page.Journal(StreamFilter(vaultId = disguisedVaultId))) })
            }
            add(
                CaptureStep("entry-sheet", if (liveDemo) 1_400L else 700L) {
                    go(Page.Journal(StreamFilter(vaultId = mainVault)))
                    m.openEntry = sampleNoteId
                },
            )
            add(
                CaptureStep("sign-in", 600L) {
                    go(Page.Journal(StreamFilter(vaultId = mainVault)))
                    m.addingAccount = true
                },
            )
        }

        val rawFilter = (args.getString("captureScreens") ?: "").trim()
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

        val featureIds = listOf(
            "feature-context-menu",
            "feature-context-menu-more",
            "feature-space-menu",
            "feature-shared-space",
            "feature-editor-formatting",
            "feature-multi-select",
            "feature-reply-composer",
            "feature-reactions",
            "feature-tag-picker",
            "feature-date-picker",
            "feature-due-date-picker",
            "feature-forward-picker",
            "feature-share-dialog",
            "feature-place-picker",
            "feature-entry-history",
            "feature-media-viewer",
            "feature-photo-info",
            "feature-photo-editor",
            "feature-sticker-picker",
            "feature-sticker-maker",
            "feature-composer-add",
            "feature-command-palette",
            "feature-search-results",
            "feature-settings-history",
        )
        val expectedPerTheme = pages.count { want(it.id) } + featureIds.count { want(it) }

        val uiAutomation = InstrumentationRegistry.getInstrumentation().uiAutomation
        var saved = 0
        for (theme in listOf("light", "dark")) {
            Log.i("EmuShots", "Switching theme=$theme")
            val isDark = theme == "dark"
            composeRule.runOnUiThread {
                val barStyle = if (isDark) {
                    SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
                } else {
                    SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
                }
                composeRule.activity.enableEdgeToEdge(statusBarStyle = barStyle, navigationBarStyle = barStyle)
                Settings.themeAs(theme)
            }
            dismissKeyboard()
            pumpFrames(400L)
            val variantDir = File(outRoot, "$variantPrefix-$theme").apply { mkdirs() }
            for (step in pages) {
                if (!want(step.id)) continue
                Log.i("EmuShots", "Capturing $variantPrefix-$theme/${step.id}")
                composeRule.runOnUiThread {
                    m.toast = null
                    step.navigate()
                }
                pumpFrames(step.settleMs)
                step.ready?.let { isReady ->
                    val deadline = SystemClock.uptimeMillis() + 5_000L
                    while (!isReady() && SystemClock.uptimeMillis() < deadline) {
                        pumpFrames(200L)
                    }
                    assertTrue("Expected screen ${step.id} to settle before capture", isReady())
                }
                dismissKeyboard()
                composeRule.runOnUiThread { m.toast = null }
                pumpFrames(250L)
                val bmp = if (step.fullPage) {
                    captureFullPage(uiAutomation, "$variantPrefix-$theme/${step.id}")
                } else {
                    takeScreen(uiAutomation, "$variantPrefix-$theme/${step.id}")
                }
                FileOutputStream(File(variantDir, "${step.id}.png")).use { out ->
                    check(bmp.compress(Bitmap.CompressFormat.PNG, 100, out)) { "PNG encode failed for ${step.id}" }
                }
                bmp.recycle()
                saved++
            }
            saved += captureEmulatorFeatures(uiAutomation, m, mainVault, sampleNoteId, variantDir, "$variantPrefix-$theme", ::want)
            if (want("journal") && want("settings")) {
                val journalBytes = File(variantDir, "journal.png").readBytes()
                val settingsBytes = File(variantDir, "settings.png").readBytes()
                assertTrue(
                    "Expected distinct screenshots for $variantPrefix-$theme/journal.png vs settings.png",
                    !journalBytes.contentEquals(settingsBytes),
                )
            }
        }
        assertEquals("Expected all requested light+dark emulator screenshots to be written", expectedPerTheme * 2, saved)

        // UTP uninstalls the debug APK after connectedDebugAndroidTest finishes, which removes
        // /sdcard/Android/data/<pkg>/. Copy the captured PNGs into /data/local/tmp so `adb pull`
        // can reliably fetch them after Gradle exits.
        val exportDir = "/data/local/tmp/notes-screenshots"
        execShell(uiAutomation, "rm -rf $exportDir")
        execShell(uiAutomation, "mkdir -p $exportDir")
        execShell(uiAutomation, "cp -r ${outRoot.absolutePath}/. $exportDir/")

        val rawVideos = (args.getString("captureVideos") ?: "").trim()
        val wantedVideos = rawVideos
            .split(',', ' ', '\n', '\t')
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
        if (wantedVideos.isNotEmpty()) {
            val framesRoot = File(outRoot.parentFile ?: outRoot, "video-frames").apply { mkdirs() }
            captureEmulatorVideos(uiAutomation, m, mainVault, lockedVaultId, sampleNoteId, "$exportDir/$variantPrefix-light", framesRoot, wantedVideos)
        }

        val exported = execShell(uiAutomation, "ls -R $exportDir")
        assertTrue(
            "Expected screenshots copied from ${outRoot.absolutePath} to $exportDir, got:\n$exported",
            (expectedPerTheme == 0 && wantedVideos.isEmpty()) || exported.contains(".png") || exported.contains(".mp4") || exported.contains("_frames"),
        )
        for (flowId in wantedVideos) {
            assertTrue(
                "Expected video output for $flowId in $exportDir, got:\n$exported",
                exported.contains("$flowId.mp4") || exported.contains("${flowId}_frames"),
            )
        }
    }

    /**
     * Records short emulator video clips either via native `screenrecord` or, when software
     * rendering (`-gpu swiftshader_indirect`) blocks AVC encoding, via ~6 fps scaled JPEG frames
     * stitched by `capture-android-emu.sh`.
     *
     * Fallback frames are written under [framesRoot] (the same shell-readable external dir as the
     * screenshots) because the `shell` uid running `cp` cannot read the app's private cache dir.
     */
    private inner class EmulatorVideoRecorder(
        private val uiAutomation: UiAutomation,
        private val destDir: String,
        private val framesRoot: File,
    ) {
        private val useScreenrecord: Boolean

        init {
            execShell(uiAutomation, "mkdir -p $destDir")
            val probePath = "/data/local/tmp/notes-screenrecord-probe.mp4"
            execShell(uiAutomation, "rm -f $probePath")
            val probePfd = uiAutomation.executeShellCommand("screenrecord --bit-rate 1500000 --time-limit 1 $probePath")
            val probeLog = runCatching {
                ParcelFileDescriptor.AutoCloseInputStream(probePfd).bufferedReader().use { it.readText() }
            }.getOrDefault("")
            val probeSize = execShell(uiAutomation, "wc -c $probePath").trim().split(Regex("\\s+")).firstOrNull()?.toLongOrNull() ?: 0L
            execShell(uiAutomation, "rm -f $probePath")
            useScreenrecord = probeSize > 2048L
            Log.i("EmuShots", "Video backend probe: useScreenrecord=$useScreenrecord (probeSize=$probeSize, log=${probeLog.take(120)})")
        }

        fun record(flowId: String, body: () -> Unit) {
            val outPath = "$destDir/$flowId.mp4"
            val framesDir = "$destDir/${flowId}_frames"
            execShell(uiAutomation, "rm -rf $outPath $framesDir")
            if (useScreenrecord) {
                recordWithScreenrecord(outPath, body)
            } else {
                recordWithFrames(flowId, framesDir, body)
            }
        }

        private fun recordWithScreenrecord(outPath: String, body: () -> Unit) {
            Log.i("EmuShots", "Recording video via screenrecord: $outPath")
            // Invoke screenrecord directly (no `sh -c '...'` quoting, which UiAutomation.executeShellCommand splits on spaces).
            val recPfd = uiAutomation.executeShellCommand("screenrecord --bit-rate 2000000 --time-limit $SCREENRECORD_LIMIT_SEC $outPath")
            // Drain stdout/stderr on a daemon thread so the pipe buffer never stalls screenrecord.
            val drainThread = thread(isDaemon = true, name = "emu-screenrecord-drain") {
                runCatching {
                    ParcelFileDescriptor.AutoCloseInputStream(recPfd).bufferedReader().use { it.readText() }
                }
            }
            try {
                Thread.sleep(350L)
                body()
                pumpFrames(500L)
            } finally {
                // SIGINT tells screenrecord to flush and finalize the MP4 `moov` atom cleanly.
                execShell(uiAutomation, "pkill -INT screenrecord")
                drainThread.join(3_000L)
                runCatching { recPfd.close() }
                Thread.sleep(600L)
            }
            val size = execShell(uiAutomation, "wc -c $outPath").trim().split(Regex("\\s+")).firstOrNull()?.toLongOrNull() ?: 0L
            Log.i("EmuShots", "Recorded $outPath ($size bytes)")
            assertTrue("Expected non-empty screenrecord MP4 at $outPath (got $size bytes)", size > 2048L)
        }

        private fun recordWithFrames(flowId: String, framesDir: String, body: () -> Unit) {
            Log.i("EmuShots", "Recording video via screenshot frames: $framesDir")
            val localFrames = File(framesRoot, "frames-$flowId")
            localFrames.deleteRecursively()
            localFrames.mkdirs()
            val recording = AtomicBoolean(true)
            val frameCount = AtomicInteger(0)
            val captureThread = thread(isDaemon = true, name = "emu-frame-capture-$flowId") {
                while (recording.get() && frameCount.get() < MAX_FALLBACK_FRAMES) {
                    val t0 = System.currentTimeMillis()
                    var raw: Bitmap? = null
                    var soft: Bitmap? = null
                    var scaled: Bitmap? = null
                    try {
                        raw = uiAutomation.takeScreenshot()
                        if (raw != null) {
                            soft = if (raw.config == Bitmap.Config.HARDWARE) raw.copy(Bitmap.Config.ARGB_8888, false) else raw
                            if (soft != null) {
                                scaled = if (soft.width > FRAME_MAX_WIDTH_PX) {
                                    val targetH = ((soft.height.toLong() * FRAME_MAX_WIDTH_PX) / soft.width).toInt().coerceAtLeast(2)
                                    Bitmap.createScaledBitmap(soft, FRAME_MAX_WIDTH_PX, targetH, true)
                                } else {
                                    soft
                                }
                                val idx = frameCount.get()
                                val dest = File(localFrames, String.format(Locale.US, "f_%04d.jpg", idx))
                                val ok = FileOutputStream(dest).use { out ->
                                    scaled.compress(Bitmap.CompressFormat.JPEG, 85, out)
                                }
                                if (ok) frameCount.incrementAndGet() else dest.delete()
                            }
                        }
                    } catch (_: Exception) {
                        // Skip single dropped frame without creating gaps in f_%04d.jpg numbering.
                    } finally {
                        if (scaled != null && scaled !== soft) scaled.recycle()
                        if (soft != null && soft !== raw) soft.recycle()
                        raw?.recycle()
                    }
                    val elapsed = System.currentTimeMillis() - t0
                    if (elapsed < FRAME_INTERVAL_MS) {
                        try {
                            Thread.sleep(FRAME_INTERVAL_MS - elapsed)
                        } catch (_: InterruptedException) {
                            break
                        }
                    }
                }
            }
            try {
                try {
                    body()
                    pumpFrames(500L)
                } finally {
                    recording.set(false)
                    captureThread.join(3_000L)
                    if (captureThread.isAlive) {
                        captureThread.interrupt()
                        captureThread.join(1_000L)
                    }
                }
                val written = frameCount.get()
                assertTrue("Expected at least 1 captured frame for $flowId", written > 0)
                val copied = execShell(
                    uiAutomation,
                    "mkdir -p $framesDir && cp -r ${localFrames.absolutePath}/. $framesDir/ && echo COPY_OK",
                )
                assertTrue("Failed to export fallback frames for $flowId to $framesDir: $copied", copied.contains("COPY_OK"))
                Log.i("EmuShots", "Exported $written JPEG frames to $framesDir")
            } finally {
                localFrames.deleteRecursively()
            }
        }
    }

    private fun dismissKeyboard() {
        composeRule.runOnUiThread {
            val imm = ApplicationProvider.getApplicationContext<Context>()
                .getSystemService(InputMethodManager::class.java)
            // Global window roots cover both Dialog-hosted TextFields (e.g. TagPicker) and resumed Activities.
            val roots = WindowInspector.getGlobalWindowViews()
            for (root in roots) {
                root.findFocus()?.clearFocus()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    root.windowInsetsController?.hide(WindowInsets.Type.ime())
                }
                imm?.hideSoftInputFromWindow(root.windowToken, 0)
            }
        }
    }

    private fun navigateClean(m: AppModel, page: Page, settingsRoute: SettingsRoute? = null, bounce: Boolean = false) {
        fun resetAndGo(target: Page, route: SettingsRoute?) {
            composeRule.runOnUiThread {
                m.toast = null
                m.addingAccount = false
                m.openNewSpace = false
                m.openEntry = null
                m.commandPaletteOpen = false
                m.shortcutsOpen = false
                m.panel = null
                m.replyingTo = null
                m.settingsRoute = route
                m.page = target
            }
        }
        dismissKeyboard()
        if (bounce) {
            resetAndGo(Page.Vaults, null)
            pumpFrames(250L)
        }
        resetAndGo(page, settingsRoute)
        dismissKeyboard()
    }

    /**
     * Scrolls a Compose menu item into view without calling `performScrollTo()`, which spins forever in
     * Compose 1.9's `do { ... } while (scrolled)` loop when `composeRule.mainClock.autoAdvance == false`
     * because `ScrollBy` animates via `withFrameNanos`.
     */
    private fun scrollNodeIntoViewBounded(node: SemanticsNode) {
        var parent = node.parent
        while (parent != null && !parent.config.contains(SemanticsActions.ScrollBy)) {
            parent = parent.parent
        }
        val scroller = parent ?: return
        val viewport = scroller.boundsInRoot
        if (viewport.height <= 0f) return
        val itemBounds = node.boundsInRoot
        val deltaY = when {
            itemBounds.bottom > viewport.bottom - 8f -> itemBounds.bottom - viewport.bottom + 24f
            itemBounds.top < viewport.top + 8f -> itemBounds.top - viewport.top - 24f
            else -> return
        }
        composeRule.runOnUiThread {
            scroller.config[SemanticsActions.ScrollBy].action?.invoke(0f, deltaY)
        }
        pumpFrames(250L)
    }

    private fun clickMenuText(label: String) {
        repeat(3) {
            val found = composeRule.onAllNodesWithText(label, useUnmergedTree = true).fetchSemanticsNodes()
            val target = found.firstOrNull() ?: return@repeat
            val before = target.boundsInRoot
            scrollNodeIntoViewBounded(target)
            val after = composeRule.onAllNodesWithText(label, useUnmergedTree = true).fetchSemanticsNodes().firstOrNull()?.boundsInRoot
            if (after == null || kotlin.math.abs(after.top - before.top) < 2f) return@repeat
        }
        composeRule.onNodeWithText(label, useUnmergedTree = true).performClick()
    }

    @OptIn(ExperimentalTestApi::class)
    private fun rightClickMiddleBubble(): Pair<Int, Int> {
        // On short landscape tablets (pixel_tablet, 800dp), the bottom pure-media bubbles can push the nearest
        // `journal-bubble` to the extreme top edge (< 48px visible) or above the LazyColumn viewport; swipe up into
        // the stream so a real text bubble is comfortably visible before right-clicking its center.
        // Never call `performScrollTo()` here because `mainClock.autoAdvance == false` causes Compose's internal
        // `do { scrollToNode } while (scrolled)` loop to hang indefinitely on animated `ScrollBy`.
        var bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
        var attempts = 0
        while (bubbles.none { it.boundsInRoot.height >= 48f } && attempts < 4) {
            val lists = composeRule.onAllNodes(hasScrollToIndexAction(), useUnmergedTree = true).fetchSemanticsNodes()
            if (lists.isNotEmpty()) {
                // Prefer the widest scrollable list (the main journal stream, not the 280dp tablet sidebar).
                val streamIdx = lists.indices.maxByOrNull { lists[it].boundsInRoot.width } ?: 0
                runCatching {
                    composeRule.onAllNodes(hasScrollToIndexAction(), useUnmergedTree = true)[streamIdx]
                        .performTouchInput { swipeDown(startY = top + height * 0.25f, endY = top + height * 0.75f) }
                }
            }
            pumpFrames(250L)
            bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            attempts++
        }
        assertTrue("Expected visible journal bubbles to right-click", bubbles.isNotEmpty())
        val visibleIndices = bubbles.indices.filter { bubbles[it].boundsInRoot.height >= 48f }
        val idx = if (visibleIndices.isNotEmpty()) {
            visibleIndices[visibleIndices.size / 2]
        } else {
            (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
        }
        val target = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx]
        target.performMouseInput { rightClick(center) }
        // Real Android DropdownMenu PopupLayout attaches asynchronously; pump until EntryMenu items appear.
        val deadline = SystemClock.uptimeMillis() + 3_000L
        while (SystemClock.uptimeMillis() < deadline) {
            pumpFrames(120L)
            if (composeRule.onAllNodesWithText("More…", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()) {
                break
            }
        }
        return idx to bubbles.size
    }

    @OptIn(ExperimentalTestApi::class)
    private fun captureEmulatorVideos(
        uiAutomation: UiAutomation,
        m: AppModel,
        personalVaultId: String,
        lockedVaultId: String,
        sampleNoteId: String,
        destDir: String,
        framesRoot: File,
        flows: List<String>,
    ) {
        val recorder = EmulatorVideoRecorder(uiAutomation, destDir, framesRoot)
        composeRule.runOnUiThread { Settings.themeAs("light") }
        pumpFrames(400L)
        val personalDraftKey = StreamFilter(vaultId = personalVaultId, sort = StreamFilter.Sort.Written).journalPath

        fun clearPersonalDraft() {
            composeRule.runOnUiThread { Drafts.set("journal", personalDraftKey, null) }
        }

        fun resetToJournal() {
            clearPersonalDraft()
            navigateClean(m, Page.Journal(StreamFilter(vaultId = personalVaultId)), bounce = true)
            pumpFrames(650L)
        }

        for (flowId in flows) {
            when (flowId) {
                "flow-context-menu" -> {
                    resetToJournal()
                    recorder.record(flowId) {
                        rightClickMiddleBubble()
                        pumpFrames(900L)
                        clickMenuText("More…")
                        pumpFrames(1_000L)
                        runCatching {
                            composeRule.onNode(hasContentDescription("Back") and hasText("More")).performClick()
                            pumpFrames(800L)
                        }.onFailure { Log.w("EmuShots", "optional step skipped: $flowId back", it) }
                    }
                }
                "flow-compose-send" -> {
                    resetToJournal()
                    recorder.record(flowId) {
                        composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0]
                            .performTextInput("Quick weekend packing checklist")
                        pumpFrames(700L)
                        composeRule.onNodeWithContentDescription("Save", useUnmergedTree = true).performClick()
                        pumpFrames(1_100L)
                    }
                    clearPersonalDraft()
                }
                "flow-search-filter" -> {
                    navigateClean(m, Page.Search, bounce = true)
                    pumpFrames(450L)
                    recorder.record(flowId) {
                        composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0].performTextInput("plan")
                        pumpFrames(850L)
                        for (chip in listOf("Notes", "Todos", "Archived")) {
                            runCatching {
                                composeRule.onAllNodesWithText(chip, substring = true, useUnmergedTree = true)[0].performClick()
                                pumpFrames(750L)
                            }.onFailure { Log.w("EmuShots", "optional step skipped: $flowId chip $chip", it) }
                        }
                    }
                }
                "flow-multi-select" -> {
                    resetToJournal()
                    recorder.record(flowId) {
                        val (idx1, _) = rightClickMiddleBubble()
                        pumpFrames(500L)
                        clickMenuText("Select")
                        pumpFrames(600L)
                        val refreshed = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
                        val secondIdx = refreshed.indices.firstOrNull { it != idx1 && refreshed[it].boundsInRoot.height >= 48f }
                        if (secondIdx != null) {
                            composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[secondIdx].performClick()
                            pumpFrames(850L)
                        }
                        runCatching {
                            composeRule.onNodeWithContentDescription("Archive", useUnmergedTree = true).performClick()
                            pumpFrames(800L)
                            composeRule.onNodeWithText("Undo", useUnmergedTree = true).performClick()
                            pumpFrames(700L)
                        }.onFailure { Log.w("EmuShots", "optional step skipped: $flowId archive/undo", it) }
                    }
                }
                "flow-board-drag" -> {
                    navigateClean(m, Page.Journal(StreamFilter(vaultId = personalVaultId, board = "state")), bounce = true)
                    pumpFrames(750L)
                    recorder.record(flowId) {
                        pumpFrames(700L)
                        val grips = composeRule.onAllNodesWithContentDescription("Drag to move, or tap for a menu", useUnmergedTree = true).fetchSemanticsNodes()
                        if (grips.isNotEmpty()) {
                            composeRule.onAllNodesWithContentDescription("Drag to move, or tap for a menu", useUnmergedTree = true)[0].performClick()
                            pumpFrames(700L)
                            runCatching {
                                composeRule.onNodeWithText("Move to Waiting", useUnmergedTree = true).performClick()
                                pumpFrames(900L)
                            }.onFailure { Log.w("EmuShots", "optional step skipped: $flowId move", it) }
                        }
                    }
                }
                "flow-editor-rich" -> {
                    resetToJournal()
                    recorder.record(flowId) {
                        composeRule.runOnUiThread { m.openEntry = sampleNoteId }
                        pumpFrames(700L)
                        composeRule.onNodeWithText("Aa", useUnmergedTree = true).performClick()
                        pumpFrames(900L)
                        composeRule.runOnUiThread { m.openEntry = null }
                        pumpFrames(500L)
                    }
                }
                "flow-wiki-links" -> {
                    resetToJournal()
                    recorder.record(flowId) {
                        composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0]
                            .performTextInput("Related to [[plan")
                        pumpFrames(1_200L)
                    }
                    // Clear the incomplete draft so subsequent flows don't reload the wiki-link popup.
                    clearPersonalDraft()
                }
                "flow-photo-viewer" -> {
                    navigateClean(m, Page.Photos(), bounce = true)
                    pumpFrames(1_200L)
                    recorder.record(flowId) {
                        composeRule.onAllNodesWithTag("photo-tile", useUnmergedTree = true)[0].performClick()
                        pumpFrames(900L)
                        composeRule.onNodeWithContentDescription("Details", useUnmergedTree = true).performClick()
                        pumpFrames(1_000L)
                        composeRule.onNodeWithText("Done", useUnmergedTree = true).performClick()
                        pumpFrames(500L)
                    }
                }
                "flow-space-switcher" -> {
                    val sharedVault = m.vaults.firstOrNull { it.name == "Family" && it.lock != "pin" }
                        ?: m.vaults.firstOrNull { (it.members ?: 1) > 1 && it.lock != "pin" }
                    resetToJournal()
                    recorder.record(flowId) {
                        pumpFrames(700L)
                        if (sharedVault != null) {
                            composeRule.runOnUiThread { m.page = Page.Journal(StreamFilter(vaultId = sharedVault.id)) }
                            pumpFrames(1_000L)
                        }
                        composeRule.runOnUiThread { m.page = Page.Journal(StreamFilter(vaultId = lockedVaultId)) }
                        pumpFrames(1_000L)
                    }
                }
                "flow-reactions-translate" -> {
                    resetToJournal()
                    dismissKeyboard()
                    pumpFrames(300L)
                    recorder.record(flowId) {
                        val buttons = composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true).fetchSemanticsNodes()
                        assertTrue("Expected at least one reaction-add button", buttons.isNotEmpty())
                        // Pick a middle visible bubble so the bottom composer/IME never obscures the button or popover.
                        val idx = buttons.size / 2
                        composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true)[idx].performClick()
                        pumpFrames(900L)
                        runCatching {
                            composeRule.onAllNodes(hasText("👍") and hasAnyAncestor(isPopup()), useUnmergedTree = true)
                                .onFirst()
                                .performClick()
                            pumpFrames(900L)
                        }.onFailure { Log.w("EmuShots", "optional step skipped: $flowId pick emoji", it) }
                    }
                }
                "flow-reply-forward" -> {
                    resetToJournal()
                    recorder.record(flowId) {
                        val sample = m.card(sampleNoteId) ?: m.cards.firstOrNull { it.vaultId == personalVaultId && !it.deleted && it.isEntry }
                        if (sample != null) {
                            composeRule.runOnUiThread { m.startReply(sample) }
                            pumpFrames(400L)
                            dismissKeyboard()
                            pumpFrames(500L)
                            composeRule.runOnUiThread { m.replyingTo = null }
                            dismissKeyboard()
                            pumpFrames(350L)
                        }
                        rightClickMiddleBubble()
                        pumpFrames(600L)
                        clickMenuText("Forward to…")
                        pumpFrames(900L)
                    }
                }
                else -> error("Unknown Android emulator video flow: $flowId")
            }
        }
    }

    @OptIn(ExperimentalTestApi::class)
    private fun captureEmulatorFeatures(
        uiAutomation: UiAutomation,
        m: AppModel,
        personalVaultId: String,
        sampleNoteId: String,
        variantDir: File,
        prefix: String,
        want: (String) -> Boolean,
    ): Int {
        fun saveShot(id: String) {
            Log.i("EmuShots", "Capturing $prefix/$id")
            composeRule.runOnUiThread { m.toast = null }
            pumpFrames(200L)
            val bmp = takeScreen(uiAutomation, "$prefix/$id")
            FileOutputStream(File(variantDir, "$id.png")).use { out ->
                check(bmp.compress(Bitmap.CompressFormat.PNG, 100, out)) { "PNG encode failed for $id" }
            }
            bmp.recycle()
        }

        fun resetToJournal() {
            navigateClean(m, Page.Journal(StreamFilter(vaultId = personalVaultId)), bounce = true)
            pumpFrames(700L)
        }

        var count = 0

        if (want("feature-context-menu")) {
            resetToJournal()
            rightClickMiddleBubble()
            assertTrue(
                "Expected EntryMenu to open for feature-context-menu",
                composeRule.onAllNodesWithText("More…", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty(),
            )
            pumpFrames(250L)
            saveShot("feature-context-menu")
            count++
        }

        if (want("feature-context-menu-more")) {
            resetToJournal()
            rightClickMiddleBubble()
            clickMenuText("More…")
            pumpFrames(350L)
            saveShot("feature-context-menu-more")
            count++
        }

        if (want("feature-space-menu")) {
            resetToJournal()
            val personalName = m.vault(personalVaultId)?.name ?: "Personal"
            composeRule.onNodeWithContentDescription("More in $personalName", useUnmergedTree = true).performClick()
            pumpFrames(450L)
            saveShot("feature-space-menu")
            count++
        }

        if (want("feature-multi-select")) {
            resetToJournal()
            val (idx1, _) = rightClickMiddleBubble()
            clickMenuText("Select")
            pumpFrames(300L)
            val refreshed = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            val secondIdx = refreshed.indices.firstOrNull { it != idx1 && refreshed[it].boundsInRoot.height >= 48f }
            if (secondIdx != null) {
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[secondIdx].performClick()
                pumpFrames(350L)
            }
            saveShot("feature-multi-select")
            count++
        }

        if (want("feature-reply-composer")) {
            resetToJournal()
            val sampleCard = m.cards.firstOrNull { it.vaultId == personalVaultId && !it.deleted && !it.archived && it.isEntry && it.title.isNotBlank() }
                ?: m.cards.firstOrNull { it.vaultId == personalVaultId && !it.deleted && it.isEntry }
            if (sampleCard != null) {
                composeRule.runOnUiThread { m.startReply(sampleCard) }
                pumpFrames(400L)
                dismissKeyboard()
                pumpFrames(200L)
            }
            saveShot("feature-reply-composer")
            composeRule.runOnUiThread { m.replyingTo = null }
            count++
        }

        if (want("feature-date-picker")) {
            resetToJournal()
            composeRule.onNodeWithText("Date", useUnmergedTree = true).performClick()
            pumpFrames(450L)
            saveShot("feature-date-picker")
            count++
        }

        val todoId = m.cards.firstOrNull { it.vaultId == personalVaultId && it.type == CardType.todo && !it.deleted && !it.archived }?.id
            ?: sampleNoteId
        val panelSteps = listOf(
            PanelStep("feature-due-date-picker", EntryPanel.Due(todoId), 450L),
            PanelStep("feature-tag-picker", EntryPanel.Tags(sampleNoteId), 450L),
            PanelStep("feature-share-dialog", EntryPanel.Share(sampleNoteId), 450L),
            PanelStep("feature-place-picker", EntryPanel.Place(sampleNoteId), 3_000L),
            PanelStep("feature-entry-history", EntryPanel.History(sampleNoteId), 900L),
        ).filter { want(it.id) }
        if (panelSteps.isNotEmpty()) {
            resetToJournal()
            for (step in panelSteps) {
                composeRule.runOnUiThread { m.panel = step.panel }
                pumpFrames(step.settleMs)
                dismissKeyboard()
                pumpFrames(200L)
                saveShot(step.id)
                composeRule.runOnUiThread { m.panel = null }
                pumpFrames(200L)
                count++
            }
        }

        if (want("feature-media-viewer") || want("feature-photo-info") || want("feature-photo-editor")) {
            navigateClean(m, Page.Photos(), bounce = true)
            pumpFrames(1_200L)
            composeRule.onAllNodesWithTag("photo-tile", useUnmergedTree = true)[0].performClick()
            pumpFrames(700L)
            if (want("feature-media-viewer")) {
                saveShot("feature-media-viewer")
                count++
            }
            if (want("feature-photo-info")) {
                composeRule.onNodeWithContentDescription("Details", useUnmergedTree = true).performClick()
                pumpFrames(450L)
                saveShot("feature-photo-info")
                count++
                composeRule.onNodeWithText("Done", useUnmergedTree = true).performClick()
                pumpFrames(250L)
            }
            if (want("feature-photo-editor")) {
                composeRule.onNodeWithContentDescription("Edit photo", useUnmergedTree = true).performClick()
                pumpFrames(550L)
                saveShot("feature-photo-editor")
                count++
            }
            // Dispose PhotosPage local viewer/editor state before Dark theme or subsequent captures.
            navigateClean(m, Page.Vaults)
            pumpFrames(200L)
        }

        if (want("feature-shared-space")) {
            val sharedVault = m.vaults.firstOrNull { it.name == "Family" && it.lock != "pin" }
                ?: m.vaults.firstOrNull { (it.members ?: 1) > 1 && it.lock != "pin" }
                ?: error("Expected shared demo space (Family) for feature-shared-space")
            navigateClean(m, Page.Journal(StreamFilter(vaultId = sharedVault.id)), bounce = true)
            pumpFrames(700L)
            saveShot("feature-shared-space")
            count++
        }

        if (want("feature-editor-formatting")) {
            resetToJournal()
            composeRule.runOnUiThread { m.openEntry = sampleNoteId }
            pumpFrames(600L)
            composeRule.onNodeWithText("Aa", useUnmergedTree = true).performClick()
            pumpFrames(400L)
            saveShot("feature-editor-formatting")
            composeRule.runOnUiThread { m.openEntry = null }
            count++
        }

        if (want("feature-reactions")) {
            resetToJournal()
            val buttons = composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true).fetchSemanticsNodes()
            assertTrue("Expected at least one reaction-add button", buttons.isNotEmpty())
            composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true)[buttons.lastIndex].performClick()
            pumpFrames(400L)
            saveShot("feature-reactions")
            count++
        }

        if (want("feature-forward-picker")) {
            resetToJournal()
            rightClickMiddleBubble()
            pumpFrames(350L)
            clickMenuText("Forward to…")
            pumpFrames(450L)
            saveShot("feature-forward-picker")
            count++
        }

        if (want("feature-sticker-maker")) {
            navigateClean(m, Page.Settings, settingsRoute = SettingsRoute.Stickers, bounce = true)
            pumpFrames(500L)
            val nodes = composeRule.onAllNodesWithText("Make a sticker", useUnmergedTree = true).fetchSemanticsNodes()
            assertTrue("Expected 'Make a sticker' button in Stickers settings", nodes.isNotEmpty())
            composeRule.onAllNodesWithText("Make a sticker", useUnmergedTree = true)[nodes.lastIndex].performClick()
            pumpFrames(500L)
            saveShot("feature-sticker-maker")
            navigateClean(m, Page.Vaults)
            count++
        }

        if (want("feature-settings-history")) {
            navigateClean(m, Page.History(), bounce = true)
            pumpFrames(500L)
            composeRule.onNodeWithText("Settings", useUnmergedTree = true).performClick()
            pumpFrames(500L)
            saveShot("feature-settings-history")
            navigateClean(m, Page.Vaults)
            count++
        }

        if (want("feature-sticker-picker")) {
            resetToJournal()
            composeRule.onNodeWithContentDescription("Emoji & stickers", useUnmergedTree = true).performClick()
            pumpFrames(450L)
            saveShot("feature-sticker-picker")
            count++
        }

        if (want("feature-composer-add")) {
            resetToJournal()
            composeRule.onNodeWithContentDescription("Add", useUnmergedTree = true).performClick()
            pumpFrames(400L)
            saveShot("feature-composer-add")
            count++
        }

        if (want("feature-command-palette")) {
            resetToJournal()
            composeRule.runOnUiThread { m.commandPaletteOpen = true }
            pumpFrames(450L)
            dismissKeyboard()
            pumpFrames(200L)
            saveShot("feature-command-palette")
            composeRule.runOnUiThread { m.commandPaletteOpen = false }
            pumpFrames(200L)
            count++
        }

        if (want("feature-search-results")) {
            navigateClean(m, Page.Search, bounce = true)
            pumpFrames(500L)
            composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0].performTextInput("plan")
            val deadline = SystemClock.uptimeMillis() + 8_000L
            while (SystemClock.uptimeMillis() < deadline) {
                pumpFrames(250L)
                val stillSearching = composeRule.onAllNodesWithText("Searching…", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
                if (m.readySearch != null && !stillSearching) break
            }
            dismissKeyboard()
            pumpFrames(250L)
            assertTrue(
                "Expected feature-search-results to finish searching before screenshot",
                composeRule.onAllNodesWithText("Searching…", useUnmergedTree = true).fetchSemanticsNodes().isEmpty(),
            )
            saveShot("feature-search-results")
            navigateClean(m, Page.Vaults)
            count++
        }
        return count
    }

    private data class PanelStep(val id: String, val panel: EntryPanel, val settleMs: Long)

    private companion object {
        /** screenrecord clip cap; ~[MAX_FALLBACK_FRAMES] x [FRAME_INTERVAL_MS] covers the same span. */
        const val SCREENRECORD_LIMIT_SEC = 14
        /** Fallback frame cadence; must match `-framerate 6` in capture-android-emu.sh. */
        const val FRAME_INTERVAL_MS = 160L
        const val MAX_FALLBACK_FRAMES = 90
        /** Must match `scale='min(720,iw)'` in capture-android-emu.sh. */
        const val FRAME_MAX_WIDTH_PX = 720
    }

    private data class CaptureStep(
        val id: String,
        val settleMs: Long,
        val fullPage: Boolean = false,
        val ready: (() -> Boolean)? = null,
        val navigate: () -> Unit,
    )

    private val verticalScrollMatcher = SemanticsMatcher("verticalScrollable") { node ->
        node.config.contains(SemanticsProperties.VerticalScrollAxisRange) &&
            node.config.contains(SemanticsActions.ScrollBy)
    }

    private fun takeScreen(uiAutomation: UiAutomation, label: String): Bitmap {
        var shot: Bitmap? = null
        repeat(3) {
            if (shot == null) {
                shot = uiAutomation.takeScreenshot()
                if (shot == null) Thread.sleep(250L)
            }
        }
        val raw = requireNotNull(shot) { "uiAutomation.takeScreenshot() returned null for $label" }
        return if (raw.config == Bitmap.Config.HARDWARE) {
            raw.copy(Bitmap.Config.ARGB_8888, false).also { raw.recycle() }
        } else {
            raw
        }
    }

    private fun findDetailScrollNode(screenWidthPx: Int): SemanticsNode? {
        val nodes = runCatching {
            composeRule.onAllNodes(verticalScrollMatcher, useUnmergedTree = true).fetchSemanticsNodes()
        }.getOrDefault(emptyList())
        // On wide/tablet screens (>= 840dp) the persistent 280dp left Sidebar is also vertically scrollable;
        // never pick it when scrolling a short detail page like Settings -> Feedback.
        val wideScreenDp = 840f
        val minDetailLeftDp = 240f
        val density = context.resources.displayMetrics.density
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

    private fun captureFullPage(uiAutomation: UiAutomation, label: String): Bitmap {
        val first = takeScreen(uiAutomation, label)
        val initialNode = findDetailScrollNode(first.width) ?: return first
        val w = first.width
        val h = first.height
        val bounds = initialNode.boundsInWindow
        val scrollTop = bounds.top.roundToInt().coerceIn(0, h - 1)
        val scrollBottom = bounds.bottom.roundToInt().coerceIn(scrollTop + 1, h)
        val scrollLeft = bounds.left.roundToInt().coerceIn(0, w - 1)
        val viewportH = scrollBottom - scrollTop
        if (viewportH < 80) return first

        val maxExtraPx = (viewportH * 4).coerceAtMost(5_200)
        val strips = mutableListOf<Bitmap>()
        var cur = initialNode.config[SemanticsProperties.VerticalScrollAxisRange].value()
        var totalExtraPx = 0
        val sidebarFillColor = if (scrollLeft > 8) {
            first.getPixel((scrollLeft / 2).coerceIn(0, w - 1), (scrollBottom - 4).coerceIn(0, h - 1))
        } else {
            0
        }

        for (stepIdx in 0 until 8) {
            val node = findDetailScrollNode(w) ?: break
            val range = node.config[SemanticsProperties.VerticalScrollAxisRange]
            val max = range.maxValue()
            val remaining = (max - cur).coerceAtMost((maxExtraPx - totalExtraPx).toFloat())
            if (remaining <= 4f) break
            val stepPx = minOf(viewportH * 0.85f, remaining)
            var scrolled = false
            composeRule.runOnUiThread {
                scrolled = node.config[SemanticsActions.ScrollBy].action?.invoke(0f, stepPx) == true
            }
            if (!scrolled) break
            pumpFrames(300L)
            val afterNode = findDetailScrollNode(w) ?: break
            val newCur = afterNode.config[SemanticsProperties.VerticalScrollAxisRange].value()
            val delta = (newCur - cur).roundToInt()
            if (delta <= 2) break

            val next = takeScreen(uiAutomation, "$label-scroll-$stepIdx")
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

    private fun initSingletons() {
        Settings.init(context)
        Drafts.init(context)
        PlaceNames.init(context)
        Attachments.init(context)
        PhotoPeopleStore.init(context)
        TelegramLiveService.init(context)
        LinkPreviews.init(context)
        FeedInteractionsStore.init(context)
    }

    private fun seedOfflineFallback(m: AppModel, mainVault: String): String {
        val today = DateKey.today()
        val tomorrow = DateKey.adding(1, today)
        val nextWeek = DateKey.adding(4, today)
        runBlocking {
            m.save(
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
            m.save(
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
            m.save(
                listOf(Entry(Entry.Kind.todo, title = "Book Kyoto train tickets", content = Doc.fromText("Morning Shinkansen window seat."), tags = listOf("travel"), due = tomorrow)),
                SaveOptions(vaultId = mainVault),
            )
            m.save(
                listOf(Entry(Entry.Kind.todo, title = "Pack camera lenses", content = Doc.fromText("35mm + spare batteries"), tags = listOf("travel"), due = nextWeek)),
                SaveOptions(vaultId = mainVault),
            )
            val filesDoc = Doc.of(
                listOf(
                    jobj("type" to j("file"), "attrs" to jobj("id" to j("demo-pdf-1"), "name" to j("launch-plan.pdf"), "mime" to j("application/pdf"), "size" to j(482_100L))),
                    jobj("type" to j("file"), "attrs" to jobj("id" to j("demo-zip-1"), "name" to j("design-assets.zip"), "mime" to j("application/zip"), "size" to j(1_240_000L))),
                ),
            )
            m.save(listOf(Entry(Entry.Kind.note, title = "Release attachments", content = filesDoc, tags = listOf("work"))), SaveOptions(vaultId = mainVault))
            val photoDoc = Doc.of(listOf(jobj("type" to j("photo"), "attrs" to jobj("id" to j("demo-photo-1"), "width" to j(1200.0), "height" to j(900.0)))))
            m.save(listOf(Entry(Entry.Kind.note, title = "Golden hour walk", content = photoDoc, tags = listOf("travel"))), SaveOptions(vaultId = mainVault))
            m.save(listOf(Entry(Entry.Kind.note, title = "Old scratch draft", content = Doc.fromText("Moved to trash"), tags = emptyList())), SaveOptions(vaultId = mainVault))
            m.refresh()
        }
        val trashed = m.cards.first { it.title == "Old scratch draft" }
        runBlocking {
            m.trash(listOf(trashed.id))
            m.toast = null
            m.refresh()
        }
        return m.cards.first { it.title == "Welcome to Notes" }.id
    }

    private fun pumpFrames(totalMs: Long) {
        val steps = 6
        val stepMs = (totalMs / steps).coerceAtLeast(40L)
        repeat(steps) {
            composeRule.mainClock.advanceTimeBy(100L)
            Thread.sleep(stepMs)
        }
        composeRule.mainClock.advanceTimeByFrame()
    }

    private fun execShell(uiAutomation: UiAutomation, command: String): String =
        ParcelFileDescriptor.AutoCloseInputStream(uiAutomation.executeShellCommand(command))
            .bufferedReader()
            .use { it.readText() }

    private fun waitUntil(
        timeoutMs: Long = 10_000L,
        detail: () -> String = { "condition not met" },
        condition: () -> Boolean,
    ) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            Thread.sleep(50)
        }
        error("Timed out after ${timeoutMs}ms: ${detail()}")
    }

    private class ScreenshotLoopbackServer : AutoCloseable {
        private val serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val pool = Executors.newCachedThreadPool()
        @Volatile private var closed = false
        val baseUrl: String = "http://127.0.0.1:${serverSocket.localPort}"
        val account = Account(id = "u-shot", email = "shot@example.com", name = "Demo User")
        val lockedVaultId = "v-diary-locked"
        val disguisedVaultId = "v-disguised-locked"
        val feedVaultId = "v-taiwan-feeds"
        val feedPostId = "feed-demo-ptt-1"
        private val nowMs = System.currentTimeMillis()
        val vaults = mutableListOf(
            Vault(id = "notes-u-shot", name = "Quick notes", owner_id = "u-shot", created_at = 1_000L),
            Vault(id = "vault-u-shot", name = "Personal", owner_id = "u-shot", created_at = 1_000L),
            Vault(id = lockedVaultId, name = "Diary", owner_id = "u-shot", lock = "pin", pin = VaultPin.hash("2468"), created_at = 2_000L),
            Vault(
                id = disguisedVaultId,
                name = "Private journal",
                owner_id = "u-shot",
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
            Vault(
                id = feedVaultId,
                name = "Taiwan Feeds",
                owner_id = "u-shot",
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
        val records = linkedMapOf(
            "locked-entry-1" to CardRecord("locked-entry-1", lockedVaultId, 2_500L, false, 1L, """{"type":"note","title":"Private reflection","tags":[],"content":{"type":"doc"}}"""),
            feedPostId to CardRecord(
                id = feedPostId,
                vault_id = feedVaultId,
                updated_at = nowMs - 15 * 60_000L,
                deleted = false,
                seq = 2L,
                payload = jobj(
                    "type" to j("note"),
                    "title" to j("[心得] 2026 分散式系統與 AI 推論架構筆記"),
                    "createdAt" to j(nowMs - 15 * 60_000L),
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
            ),
            "feed-demo-dcard-1" to CardRecord(
                id = "feed-demo-dcard-1",
                vault_id = feedVaultId,
                updated_at = nowMs - 5 * 60_000L,
                deleted = false,
                seq = 3L,
                payload = jobj(
                    "type" to j("note"),
                    "title" to j("2026 系統架構面試心得與白板整理"),
                    "createdAt" to j(nowMs - 5 * 60_000L),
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
            ),
        )
        var seq = 3L

        init {
            Thread {
                while (!closed) {
                    val sock = runCatching { serverSocket.accept() }.getOrNull() ?: break
                    if (closed) {
                        runCatching { sock.close() }
                        break
                    }
                    runCatching { pool.submit { handleSocket(sock) } }.onFailure { runCatching { sock.close() } }
                }
            }.apply { isDaemon = true; start() }
        }

        private fun handleSocket(sock: Socket) {
            sock.use { s ->
                val inp = BufferedInputStream(s.getInputStream())
                val out = s.getOutputStream()
                val reqLine = readLineAscii(inp) ?: return
                val parts = reqLine.split(' ')
                if (parts.size < 2) return
                val method = parts[0]
                val target = parts[1]
                var contentLength = 0
                while (true) {
                    val line = readLineAscii(inp) ?: break
                    if (line.isEmpty()) break
                    val colon = line.indexOf(':')
                    if (colon > 0 && line.substring(0, colon).trim().equals("Content-Length", ignoreCase = true)) {
                        contentLength = line.substring(colon + 1).trim().toIntOrNull() ?: 0
                    }
                }
                val body = if (contentLength > 0) {
                    val buf = ByteArray(contentLength)
                    var read = 0
                    while (read < contentLength) {
                        val n = inp.read(buf, read, contentLength - read)
                        if (n <= 0) break
                        read += n
                    }
                    String(buf, 0, read, Charsets.UTF_8)
                } else ""
                val path = target.substringBefore('?')
                val response = synchronized(this) { route(method, path, body) }
                val bytes = response.toByteArray(Charsets.UTF_8)
                out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
                out.write(bytes)
                out.flush()
            }
        }

        private fun route(method: String, path: String, body: String): String = when {
            path == "/api/me" || path == "/api/auth/me" -> json.encodeToString(SessionInfo.serializer(), SessionInfo(user = account, vaults = vaults.toList()))
            path == "/api/vaults" && method == "GET" -> json.encodeToString(kotlinx.serialization.builtins.ListSerializer(Vault.serializer()), vaults.toList())
            path.startsWith("/api/vaults/") && path.endsWith("/members") && method == "GET" ->
                json.encodeToString(
                    VaultPeople.serializer(),
                    VaultPeople(
                        members = listOf(
                            VaultMember(
                                user_id = account.id,
                                name = account.name,
                                email = account.email,
                                role = "owner",
                                isYou = true,
                            ),
                        ),
                        invites = emptyList(),
                    ),
                )
            path.startsWith("/api/vaults/") && path.endsWith("/invite-links") && method == "GET" -> """{"links":[]}"""
            path == "/api/sync/pull" -> json.encodeToString(PullResponse.serializer(), PullResponse(records = records.values.toList(), next = seq, more = false))
            path == "/api/sync/push" -> {
                val results = mutableListOf<kotlinx.serialization.json.JsonElement>()
                val recs = parseJson(body)["records"].arr ?: emptyList()
                for (el in recs) {
                    val o = el.obj ?: continue
                    val id = o["id"].str ?: continue
                    val rec = CardRecord(id, o["vault_id"].str ?: "vault-u-shot", o["updated_at"].toString().toLongOrNull() ?: 1L, o["deleted"].toString() == "true", ++seq, o["payload"].str ?: "{}")
                    records[id] = rec
                    results.add(jobj("id" to j(id), "status" to j("ok"), "seq" to j(rec.seq)))
                }
                jobj("results" to JsonArray(results)).toString()
            }
            path == "/api/shared" -> """{"shared":[],"vaultShares":[],"commentCounts":{}}"""
            path == "/api/chat-folders" -> """{"folders":[]}"""
            path == "/api/notify-default" -> """{"mode":"all"}"""
            path == "/api/feeds/reads" -> """{"reads":[],"at":1}"""
            path == "/api/drafts" -> """{"drafts":[]}"""
            path == "/api/photo-places" -> """{"places":[],"version":"0"}"""
            path == "/api/photo-vision" -> """{"rows":[]}"""
            else -> "{}"
        }

        private fun readLineAscii(inp: BufferedInputStream): String? {
            val sb = StringBuilder()
            while (true) {
                val b = inp.read()
                if (b < 0) return if (sb.isEmpty()) null else sb.toString()
                if (b == '\n'.code) break
                if (b != '\r'.code) sb.append(b.toChar())
            }
            return sb.toString()
        }

        override fun close() {
            closed = true
            runCatching { serverSocket.close() }
            pool.shutdownNow()
        }
    }
}
