package dev.notesapp.app

import android.app.UiAutomation
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performMouseInput
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.rightClick
import kotlin.math.roundToInt
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.notesapp.core.Account
import dev.notesapp.core.CardLocation
import dev.notesapp.core.CardRecord
import dev.notesapp.core.CardType
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.PullResponse
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.ServerApi
import dev.notesapp.core.SessionInfo
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultPin
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.j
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
import java.util.concurrent.Executors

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
    val composeRule = createComposeRule()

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
        val sampleNoteId: String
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
            val locked = m.vaults.firstOrNull { it.name == "Diary" && it.lock == "pin" }
                ?: m.vaults.first { it.lock == "pin" }
            val sample = m.cards.firstOrNull { it.id == "demo-note-launch" && !it.deleted }
                ?: m.cards.first { it.vaultId == personal.id && !it.deleted && it.title.isNotBlank() }

            mainVault = personal.id
            lockedVaultId = locked.id
            sampleNoteId = sample.id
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
            sampleNoteId = seedOfflineFallback(m, mainVault)
        }

        Log.i("EmuShots", "Mounting Root (liveDemo=$liveDemo, cards=${m.cards.size}, vaults=${m.vaults.size})")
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
            m.openEntry = null
            m.settingsRoute = settingsRoute
            m.page = page
        }

        val pages = listOf(
            CaptureStep("journal", photoSettleMs) { go(Page.Journal(StreamFilter(vaultId = mainVault))) },
            CaptureStep("board", 600L) { go(Page.Journal(StreamFilter(vaultId = mainVault, board = "state"))) },
            CaptureStep("today", 600L) { go(Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.today, across = true))) },
            CaptureStep("upcoming", 600L) { go(Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.upcoming, across = true))) },
            CaptureStep("calendar", 600L) { go(Page.Calendar()) },
            CaptureStep("timeline", 600L) { go(Page.Timeline()) },
            CaptureStep("photos", if (liveDemo) 1_800L else 600L) { go(Page.Photos()) },
            CaptureStep("links", 600L) { go(Page.Links()) },
            CaptureStep("files", 600L) { go(Page.Files()) },
            CaptureStep("map", 2_000L) { go(Page.Map()) },
            CaptureStep("spaces", 600L, fullPage = true) { go(Page.Vaults) },
            CaptureStep("space-settings", 600L, fullPage = true) { go(Page.SpaceSettings(mainVault)) },
            CaptureStep("tags", 600L, fullPage = true) { go(Page.Tags) },
            CaptureStep("search", 600L) { go(Page.Search) },
            CaptureStep("archive", 600L) { go(Page.Journal(StreamFilter(archived = true, across = true))) },
            CaptureStep("templates", 600L) { go(Page.Journal(StreamFilter(template = true, across = true))) },
            CaptureStep("trash", 600L) { go(Page.Trash()) },
            CaptureStep("history", 600L) { go(Page.History()) },
            CaptureStep("settings", 600L, fullPage = true) { go(Page.Settings, null) },
            CaptureStep("settings-account", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Account) },
            CaptureStep("settings-notifications", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Notifications) },
            CaptureStep("settings-appearance", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Appearance) },
            CaptureStep("settings-writing", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Writing) },
            CaptureStep("settings-stickers", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Stickers) },
            CaptureStep("settings-privacy", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Privacy) },
            CaptureStep("settings-data", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Data) },
            CaptureStep("settings-feedback", 600L, fullPage = true) { go(Page.Settings, SettingsRoute.Feedback) },
            CaptureStep("locked-space", 600L) { go(Page.Journal(StreamFilter(vaultId = lockedVaultId))) },
            CaptureStep("entry-sheet", if (liveDemo) 1_400L else 700L) { m.addingAccount = false; m.settingsRoute = null; m.page = Page.Journal(StreamFilter(vaultId = mainVault)); m.openEntry = sampleNoteId },
            CaptureStep("sign-in", 600L) { m.openEntry = null; m.settingsRoute = null; m.addingAccount = true },
        )

        val rawFilter = (InstrumentationRegistry.getArguments().getString("captureScreens") ?: "").trim()
        val wantedScreens: Set<String>? = rawFilter
            .split(',', ' ', '\n', '\t')
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .takeIf { it.isNotEmpty() }
            ?.toSet()
        fun want(id: String) = wantedScreens == null || id.lowercase() in wantedScreens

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
            "feature-search-results",
            "feature-settings-history",
        )
        val expectedPerTheme = pages.count { want(it.id) } + featureIds.count { want(it) }

        val uiAutomation = InstrumentationRegistry.getInstrumentation().uiAutomation
        var saved = 0
        for (theme in listOf("light", "dark")) {
            Log.i("EmuShots", "Switching theme=$theme")
            composeRule.runOnUiThread { Settings.themeAs(theme) }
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
                composeRule.runOnUiThread { m.toast = null }
                pumpFrames(200L)
                val bmp = if (step.fullPage) {
                    captureFullPage(uiAutomation, "$variantPrefix-$theme/${step.id}")
                } else {
                    takeScreen(uiAutomation, "$variantPrefix-$theme/${step.id}")
                }
                FileOutputStream(File(variantDir, "${step.id}.png")).use { out ->
                    bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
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

        val rawVideos = (InstrumentationRegistry.getArguments().getString("captureVideos") ?: "").trim()
        val wantedVideos = rawVideos
            .split(',', ' ', '\n', '\t')
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
        if (wantedVideos.isNotEmpty()) {
            captureEmulatorVideos(uiAutomation, m, mainVault, lockedVaultId, sampleNoteId, "$exportDir/$variantPrefix-light", wantedVideos)
        }

        val exported = execShell(uiAutomation, "ls -R $exportDir")
        assertTrue(
            "Expected screenshots copied from ${outRoot.absolutePath} to $exportDir, got:\n$exported",
            (expectedPerTheme == 0 && wantedVideos.isEmpty()) || exported.contains(".png") || exported.contains(".mp4"),
        )
    }

    @OptIn(ExperimentalTestApi::class)
    private fun captureEmulatorVideos(
        uiAutomation: UiAutomation,
        m: AppModel,
        mainVault: String,
        lockedVaultId: String,
        sampleNoteId: String,
        destDir: String,
        flows: List<String>,
    ) {
        execShell(uiAutomation, "mkdir -p $destDir")
        composeRule.runOnUiThread { Settings.themeAs("light") }
        pumpFrames(400L)

        fun resetToJournal() {
            composeRule.runOnUiThread {
                m.toast = null
                m.addingAccount = false
                m.openEntry = null
                m.panel = null
                m.replyingTo = null
                m.settingsRoute = null
                m.page = Page.Vaults
            }
            pumpFrames(250L)
            composeRule.runOnUiThread {
                m.page = Page.Journal(StreamFilter(vaultId = mainVault))
            }
            pumpFrames(650L)
        }

        // Probe native `screenrecord` once: on Linux CI emulators with software rendering (-gpu swiftshader_indirect),
        // Hardware/software AVC encoding sometimes exits immediately with a 0-byte file. When that happens, fall back
        // to capturing frames via UiAutomation.takeScreenshot() and letting capture-android-emu.sh stitch them with ffmpeg.
        val probePath = "/data/local/tmp/notes-screenrecord-probe.mp4"
        execShell(uiAutomation, "rm -f $probePath")
        val probePfd = uiAutomation.executeShellCommand("screenrecord --bit-rate 1500000 --time-limit 1 $probePath")
        val probeLog = runCatching {
            ParcelFileDescriptor.AutoCloseInputStream(probePfd).bufferedReader().use { it.readText() }
        }.getOrDefault("")
        val probeSize = execShell(uiAutomation, "wc -c $probePath").trim().split(Regex("\\s+")).firstOrNull()?.toLongOrNull() ?: 0L
        execShell(uiAutomation, "rm -f $probePath")
        val useScreenrecord = probeSize > 2048L
        Log.i("EmuShots", "Video backend probe: useScreenrecord=$useScreenrecord (probeSize=$probeSize, log=${probeLog.take(120)})")

        fun recordFlow(flowId: String, body: () -> Unit) {
            val outPath = "$destDir/$flowId.mp4"
            val framesDir = "$destDir/${flowId}_frames"
            execShell(uiAutomation, "rm -rf $outPath $framesDir")
            if (useScreenrecord) {
                Log.i("EmuShots", "Recording video via screenrecord: $outPath")
                // Invoke screenrecord directly (no `sh -c '...'` quoting, which UiAutomation.executeShellCommand splits on spaces).
                val recPfd = uiAutomation.executeShellCommand("screenrecord --bit-rate 2000000 --time-limit 14 $outPath")
                val drainThread = Thread {
                    runCatching {
                        ParcelFileDescriptor.AutoCloseInputStream(recPfd).bufferedReader().use { it.readText() }
                    }
                }.apply { isDaemon = true; start() }
                Thread.sleep(350L)
                try {
                    body()
                    pumpFrames(500L)
                } finally {
                    execShell(uiAutomation, "pkill -INT screenrecord")
                    drainThread.join(3_000L)
                    Thread.sleep(600L)
                }
                val size = execShell(uiAutomation, "wc -c $outPath").trim().split(Regex("\\s+")).firstOrNull()?.toLongOrNull() ?: 0L
                Log.i("EmuShots", "Recorded $outPath ($size bytes)")
                return
            }

            // Software-emulator fallback: capture ~6 fps PNG frames into `${flowId}_frames/` for ffmpeg stitching.
            Log.i("EmuShots", "Recording video via screenshot frames: $framesDir")
            val localFrames = File(InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, "frames-$flowId")
            localFrames.deleteRecursively()
            localFrames.mkdirs()
            val recording = java.util.concurrent.atomic.AtomicBoolean(true)
            var frameIndex = 0
            val captureThread = Thread {
                while (recording.get() && frameIndex < 90) {
                    val t0 = System.currentTimeMillis()
                    runCatching {
                        val bmp = uiAutomation.takeScreenshot()
                        if (bmp != null) {
                            val name = String.format(java.util.Locale.US, "f_%04d.png", frameIndex++)
                            FileOutputStream(File(localFrames, name)).use { out ->
                                bmp.compress(Bitmap.CompressFormat.PNG, 85, out)
                            }
                            bmp.recycle()
                        }
                    }
                    val elapsed = System.currentTimeMillis() - t0
                    if (elapsed < 160L) Thread.sleep(160L - elapsed)
                }
            }.apply { isDaemon = true; start() }
            try {
                body()
                pumpFrames(500L)
            } finally {
                recording.set(false)
                captureThread.join(3_000L)
            }
            if (frameIndex > 0) {
                execShell(uiAutomation, "mkdir -p $framesDir")
                execShell(uiAutomation, "cp -r ${localFrames.absolutePath}/. $framesDir/")
                Log.i("EmuShots", "Exported $frameIndex frames to $framesDir")
            }
            localFrames.deleteRecursively()
        }

        for (flowId in flows) {
            when (flowId) {
                "flow-context-menu" -> {
                    resetToJournal()
                    recordFlow(flowId) {
                        val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
                        if (bubbles.isNotEmpty()) {
                            val idx = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                            composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx]
                                .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                            pumpFrames(900L)
                            runCatching {
                                composeRule.onNodeWithText("More…", useUnmergedTree = true).performClick()
                                pumpFrames(1_000L)
                            }
                            runCatching {
                                composeRule.onNodeWithText("← More", useUnmergedTree = true).performClick()
                                pumpFrames(800L)
                            }
                        }
                    }
                }
                "flow-compose-send" -> {
                    resetToJournal()
                    recordFlow(flowId) {
                        runCatching {
                            composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0]
                                .performTextInput("Quick weekend packing checklist")
                            pumpFrames(700L)
                            composeRule.onNodeWithContentDescription("Send", useUnmergedTree = true).performClick()
                            pumpFrames(1_100L)
                        }
                    }
                }
                "flow-search-filter" -> {
                    composeRule.runOnUiThread {
                        m.toast = null
                        m.addingAccount = false
                        m.openEntry = null
                        m.panel = null
                        m.replyingTo = null
                        m.settingsRoute = null
                        m.page = Page.Search
                    }
                    pumpFrames(450L)
                    recordFlow(flowId) {
                        runCatching {
                            composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0].performTextInput("plan")
                            pumpFrames(850L)
                        }
                        for (chip in listOf("Notes", "Todos", "Archived")) {
                            runCatching {
                                composeRule.onAllNodesWithText(chip, substring = true, useUnmergedTree = true)[0].performClick()
                                pumpFrames(750L)
                            }
                        }
                    }
                }
                "flow-multi-select" -> {
                    resetToJournal()
                    recordFlow(flowId) {
                        val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
                        if (bubbles.isNotEmpty()) {
                            val idx1 = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                            composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx1]
                                .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                            pumpFrames(600L)
                            runCatching {
                                composeRule.onNodeWithText("Select", useUnmergedTree = true).performClick()
                                pumpFrames(600L)
                            }
                            if (bubbles.size > 1) {
                                val idx2 = if (idx1 > 0) idx1 - 1 else 1
                                runCatching {
                                    composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx2].performClick()
                                    pumpFrames(850L)
                                }
                            }
                            runCatching {
                                composeRule.onNodeWithContentDescription("Archive", useUnmergedTree = true).performClick()
                                pumpFrames(800L)
                                composeRule.onNodeWithText("Undo", useUnmergedTree = true).performClick()
                                pumpFrames(700L)
                            }
                        }
                    }
                }
                "flow-board-drag" -> {
                    composeRule.runOnUiThread {
                        m.toast = null
                        m.openEntry = null
                        m.panel = null
                        m.page = Page.Journal(StreamFilter(vaultId = mainVault, board = "state"))
                    }
                    pumpFrames(700L)
                    recordFlow(flowId) {
                        pumpFrames(1_200L)
                        runCatching {
                            composeRule.onAllNodesWithText("In progress", substring = true, useUnmergedTree = true)[0].performClick()
                            pumpFrames(900L)
                        }
                    }
                }
                "flow-editor-rich" -> {
                    resetToJournal()
                    recordFlow(flowId) {
                        composeRule.runOnUiThread { m.openEntry = sampleNoteId }
                        pumpFrames(700L)
                        runCatching {
                            composeRule.onNodeWithText("Aa", useUnmergedTree = true).performClick()
                            pumpFrames(900L)
                        }
                        composeRule.runOnUiThread { m.openEntry = null }
                        pumpFrames(500L)
                    }
                }
                "flow-wiki-links" -> {
                    resetToJournal()
                    recordFlow(flowId) {
                        runCatching {
                            composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0]
                                .performTextInput("Related to [[plan")
                            pumpFrames(1_200L)
                        }
                    }
                }
                "flow-photo-viewer" -> {
                    composeRule.runOnUiThread {
                        m.toast = null
                        m.openEntry = null
                        m.panel = null
                        m.page = Page.Photos()
                    }
                    pumpFrames(1_200L)
                    recordFlow(flowId) {
                        runCatching {
                            composeRule.onAllNodesWithTag("photo-tile", useUnmergedTree = true)[0].performClick()
                            pumpFrames(900L)
                            composeRule.onNodeWithContentDescription("Details", useUnmergedTree = true).performClick()
                            pumpFrames(1_000L)
                            composeRule.onNodeWithContentDescription("Details", useUnmergedTree = true).performClick()
                            pumpFrames(500L)
                        }
                    }
                }
                "flow-space-switcher" -> {
                    val sharedVault = m.vaults.firstOrNull { it.name == "Family" && it.lock != "pin" }
                        ?: m.vaults.firstOrNull { (it.members ?: 1) > 1 && it.lock != "pin" }
                    resetToJournal()
                    recordFlow(flowId) {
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
                    recordFlow(flowId) {
                        runCatching {
                            val buttons = composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true).fetchSemanticsNodes()
                            if (buttons.isNotEmpty()) {
                                composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true)[buttons.lastIndex].performClick()
                                pumpFrames(900L)
                            }
                        }
                    }
                }
                "flow-reply-forward" -> {
                    resetToJournal()
                    recordFlow(flowId) {
                        val sample = m.card(sampleNoteId) ?: m.cards.firstOrNull { it.vaultId == mainVault && !it.deleted && it.isEntry }
                        if (sample != null) {
                            composeRule.runOnUiThread { m.startReply(sample) }
                            pumpFrames(900L)
                            composeRule.runOnUiThread { m.replyingTo = null }
                        }
                        val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
                        if (bubbles.isNotEmpty()) {
                            val idx = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                            composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx]
                                .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                            pumpFrames(600L)
                            runCatching {
                                composeRule.onNodeWithText("Forward to…", useUnmergedTree = true).performClick()
                                pumpFrames(900L)
                            }
                        }
                    }
                }
            }
        }
    }

    @OptIn(ExperimentalTestApi::class)
    private fun captureEmulatorFeatures(
        uiAutomation: UiAutomation,
        m: AppModel,
        mainVault: String,
        sampleNoteId: String,
        variantDir: File,
        prefix: String,
        want: (String) -> Boolean,
    ): Int {
        fun saveShot(id: String) {
            Log.i("EmuShots", "Capturing $prefix/$id")
            composeRule.runOnUiThread { m.toast = null }
            pumpFrames(250L)
            val bmp = takeScreen(uiAutomation, "$prefix/$id")
            FileOutputStream(File(variantDir, "$id.png")).use { out ->
                bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            }
            bmp.recycle()
        }

        fun resetToJournal() {
            composeRule.runOnUiThread {
                m.toast = null
                m.addingAccount = false
                m.openEntry = null
                m.panel = null
                m.replyingTo = null
                m.settingsRoute = null
                m.page = Page.Vaults
            }
            pumpFrames(300L)
            composeRule.runOnUiThread {
                m.page = Page.Journal(StreamFilter(vaultId = mainVault))
            }
            pumpFrames(700L)
        }

        var count = 0

        // 1. Entry context menu (right-click a text/todo bubble near its top-left so photos aren't opened).
        if (want("feature-context-menu")) {
            resetToJournal()
            val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            if (bubbles.isNotEmpty()) {
                val pickIdx = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[pickIdx]
                    .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                pumpFrames(400L)
            }
            saveShot("feature-context-menu")
            count++
        }

        // 1b. Entry context menu → More… submenu.
        if (want("feature-context-menu-more")) {
            resetToJournal()
            val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            if (bubbles.isNotEmpty()) {
                val pickIdx = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[pickIdx]
                    .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                pumpFrames(350L)
                runCatching {
                    composeRule.onNodeWithText("More…", useUnmergedTree = true).performClick()
                    pumpFrames(350L)
                }
            }
            saveShot("feature-context-menu-more")
            count++
        }

        // 2. Space menu (⋯) sheet.
        if (want("feature-space-menu")) {
            resetToJournal()
            val personalName = m.vault(mainVault)?.name ?: "Personal"
            runCatching {
                composeRule.onNodeWithContentDescription("More in $personalName", useUnmergedTree = true).performClick()
                pumpFrames(450L)
            }
            saveShot("feature-space-menu")
            count++
        }

        // 2b. Multi-select batch bar.
        if (want("feature-multi-select")) {
            resetToJournal()
            val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            if (bubbles.isNotEmpty()) {
                val idx1 = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx1]
                    .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                pumpFrames(350L)
                runCatching {
                    composeRule.onNodeWithText("Select", useUnmergedTree = true).performClick()
                    pumpFrames(300L)
                }
                if (bubbles.size > 1) {
                    val idx2 = if (idx1 > 0) idx1 - 1 else 1
                    runCatching {
                        composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx2].performClick()
                        pumpFrames(350L)
                    }
                }
            }
            saveShot("feature-multi-select")
            count++
        }

        // 2c. Reply composer strip.
        if (want("feature-reply-composer")) {
            resetToJournal()
            val sampleCard = m.cards.firstOrNull { it.vaultId == mainVault && !it.deleted && !it.archived && it.isEntry && it.title.isNotBlank() }
                ?: m.cards.firstOrNull { it.vaultId == mainVault && !it.deleted && it.isEntry }
            if (sampleCard != null) {
                composeRule.runOnUiThread { m.startReply(sampleCard) }
                pumpFrames(400L)
            }
            saveShot("feature-reply-composer")
            composeRule.runOnUiThread { m.replyingTo = null }
            count++
        }

        // 2d. Date filter picker.
        if (want("feature-date-picker")) {
            resetToJournal()
            runCatching {
                composeRule.onNodeWithText("Date", useUnmergedTree = true).performClick()
                pumpFrames(450L)
            }
            saveShot("feature-date-picker")
            count++
        }

        // 2e. Todo Due Date picker.
        if (want("feature-due-date-picker")) {
            resetToJournal()
            val todo = m.cards.firstOrNull { it.type == CardType.todo && !it.deleted && !it.archived }
                ?: m.cards.firstOrNull { it.vaultId == mainVault && !it.deleted && it.isEntry }
            if (todo != null) {
                composeRule.runOnUiThread { m.panel = EntryPanel.Due(todo.id) }
                pumpFrames(450L)
            }
            saveShot("feature-due-date-picker")
            composeRule.runOnUiThread { m.panel = null }
            count++
        }

        // 2f. Fullscreen Photo / Media viewer, Photo Info/EXIF drawer, and Photo Editor.
        val wantPhotoFeature = want("feature-media-viewer") || want("feature-photo-info") || want("feature-photo-editor")
        if (wantPhotoFeature) {
            composeRule.runOnUiThread {
                m.toast = null
                m.addingAccount = false
                m.openEntry = null
                m.panel = null
                m.replyingTo = null
                m.settingsRoute = null
                m.page = Page.Photos()
            }
            pumpFrames(1_200L)
            runCatching {
                composeRule.onAllNodesWithTag("photo-tile", useUnmergedTree = true)[0].performClick()
                pumpFrames(700L)
            }
            if (want("feature-media-viewer")) {
                saveShot("feature-media-viewer")
                count++
            }
            if (want("feature-photo-info")) {
                runCatching {
                    composeRule.onNodeWithContentDescription("Details", useUnmergedTree = true).performClick()
                    pumpFrames(450L)
                }
                saveShot("feature-photo-info")
                count++
                runCatching {
                    composeRule.onNodeWithContentDescription("Details", useUnmergedTree = true).performClick()
                    pumpFrames(250L)
                }
            }
            if (want("feature-photo-editor")) {
                runCatching {
                    composeRule.onNodeWithContentDescription("Edit photo", useUnmergedTree = true).performClick()
                    pumpFrames(550L)
                }
                saveShot("feature-photo-editor")
                count++
            }
        }

        // 2g. Shared Space & Chat (Family).
        if (want("feature-shared-space")) {
            val sharedVault = m.vaults.firstOrNull { it.name == "Family" && it.lock != "pin" }
                ?: m.vaults.firstOrNull { (it.members ?: 1) > 1 && it.lock != "pin" }
                ?: m.vault(mainVault)
            composeRule.runOnUiThread {
                m.toast = null
                m.addingAccount = false
                m.openEntry = null
                m.panel = null
                m.replyingTo = null
                m.settingsRoute = null
                m.page = Page.Journal(StreamFilter(vaultId = sharedVault?.id ?: mainVault))
            }
            pumpFrames(700L)
            saveShot("feature-shared-space")
            count++
        }

        // 2h. Rich Editor & Formatting toolbar (Aa).
        if (want("feature-editor-formatting")) {
            resetToJournal()
            composeRule.runOnUiThread { m.openEntry = sampleNoteId }
            pumpFrames(600L)
            runCatching {
                composeRule.onNodeWithText("Aa", useUnmergedTree = true).performClick()
                pumpFrames(400L)
            }
            saveShot("feature-editor-formatting")
            composeRule.runOnUiThread { m.openEntry = null }
            count++
        }

        // 2i. Emoji Reactions Picker.
        if (want("feature-reactions")) {
            resetToJournal()
            runCatching {
                val buttons = composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true).fetchSemanticsNodes()
                if (buttons.isNotEmpty()) {
                    composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true)[buttons.lastIndex].performClick()
                    pumpFrames(400L)
                }
            }
            saveShot("feature-reactions")
            count++
        }

        // 2j. Tag Picker panel.
        if (want("feature-tag-picker")) {
            resetToJournal()
            composeRule.runOnUiThread { m.panel = EntryPanel.Tags(sampleNoteId) }
            pumpFrames(450L)
            saveShot("feature-tag-picker")
            composeRule.runOnUiThread { m.panel = null }
            count++
        }

        // 2k. Forward-to-Space Picker.
        if (want("feature-forward-picker")) {
            resetToJournal()
            val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            if (bubbles.isNotEmpty()) {
                val idx = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx]
                    .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                pumpFrames(350L)
                runCatching {
                    composeRule.onNodeWithText("Forward to…", useUnmergedTree = true).performClick()
                    pumpFrames(450L)
                }
            }
            saveShot("feature-forward-picker")
            count++
        }

        // 2l. Share & Public Link dialog.
        if (want("feature-share-dialog")) {
            resetToJournal()
            composeRule.runOnUiThread { m.panel = EntryPanel.Share(sampleNoteId) }
            pumpFrames(450L)
            saveShot("feature-share-dialog")
            composeRule.runOnUiThread { m.panel = null }
            count++
        }

        // 2m. Place Picker (Map Pin).
        if (want("feature-place-picker")) {
            resetToJournal()
            composeRule.runOnUiThread { m.panel = EntryPanel.Place(sampleNoteId) }
            pumpFrames(1_000L)
            saveShot("feature-place-picker")
            composeRule.runOnUiThread { m.panel = null }
            count++
        }

        // 2n. Entry Version History.
        if (want("feature-entry-history")) {
            resetToJournal()
            composeRule.runOnUiThread { m.panel = EntryPanel.History(sampleNoteId) }
            pumpFrames(500L)
            saveShot("feature-entry-history")
            composeRule.runOnUiThread { m.panel = null }
            count++
        }

        // 2o. Sticker Maker (Cutout).
        if (want("feature-sticker-maker")) {
            composeRule.runOnUiThread {
                m.toast = null
                m.addingAccount = false
                m.openEntry = null
                m.panel = null
                m.replyingTo = null
                m.settingsRoute = SettingsRoute.Stickers
                m.page = Page.Settings
            }
            pumpFrames(500L)
            runCatching {
                val nodes = composeRule.onAllNodesWithText("Make a sticker", useUnmergedTree = true).fetchSemanticsNodes()
                if (nodes.isNotEmpty()) {
                    composeRule.onAllNodesWithText("Make a sticker", useUnmergedTree = true)[nodes.lastIndex].performClick()
                    pumpFrames(500L)
                }
            }
            saveShot("feature-sticker-maker")
            count++
        }

        // 2p. Settings & AI Activity History.
        if (want("feature-settings-history")) {
            composeRule.runOnUiThread {
                m.toast = null
                m.addingAccount = false
                m.openEntry = null
                m.panel = null
                m.replyingTo = null
                m.settingsRoute = null
                m.page = Page.History()
            }
            pumpFrames(500L)
            runCatching {
                composeRule.onNodeWithText("Settings", useUnmergedTree = true).performClick()
                pumpFrames(500L)
            }
            saveShot("feature-settings-history")
            count++
        }

        // 3. Emoji & Stickers picker tray above the composer.
        if (want("feature-sticker-picker")) {
            resetToJournal()
            runCatching {
                composeRule.onNodeWithContentDescription("Emoji & stickers", useUnmergedTree = true).performClick()
                pumpFrames(450L)
            }
            saveShot("feature-sticker-picker")
            count++
        }

        // 4. Composer Add (+) menu.
        if (want("feature-composer-add")) {
            resetToJournal()
            runCatching {
                composeRule.onNodeWithContentDescription("Add", useUnmergedTree = true).performClick()
                pumpFrames(400L)
            }
            saveShot("feature-composer-add")
            count++
        }

        // 5. Search results with category filter chips & Archived toggle.
        if (want("feature-search-results")) {
            composeRule.runOnUiThread {
                m.toast = null
                m.addingAccount = false
                m.openEntry = null
                m.panel = null
                m.replyingTo = null
                m.settingsRoute = null
                m.page = Page.Search
            }
            pumpFrames(500L)
            runCatching {
                composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0].performTextInput("plan")
                pumpFrames(450L)
            }
            saveShot("feature-search-results")
            count++
        }
        return count
    }

    private data class CaptureStep(
        val id: String,
        val settleMs: Long,
        val fullPage: Boolean = false,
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

    private fun findDetailScrollNode(): SemanticsNode? {
        val nodes = runCatching {
            composeRule.onAllNodes(verticalScrollMatcher, useUnmergedTree = true).fetchSemanticsNodes()
        }.getOrDefault(emptyList())
        return nodes
            .filter { node ->
                val range = node.config[SemanticsProperties.VerticalScrollAxisRange]
                range.maxValue() > 12f && node.boundsInWindow.height > 80f
            }
            .maxWithOrNull(
                compareBy<SemanticsNode> { it.boundsInWindow.right }
                    .thenBy { it.boundsInWindow.width * it.boundsInWindow.height },
            )
    }

    private fun captureFullPage(uiAutomation: UiAutomation, label: String): Bitmap {
        val first = takeScreen(uiAutomation, label)
        val initialNode = findDetailScrollNode() ?: return first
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
            val node = findDetailScrollNode() ?: break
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
            val afterNode = findDetailScrollNode() ?: break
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
        val vaults = mutableListOf(
            Vault(id = "notes-u-shot", name = "Quick notes", owner_id = "u-shot", created_at = 1_000L),
            Vault(id = "vault-u-shot", name = "Personal", owner_id = "u-shot", created_at = 1_000L),
            Vault(id = lockedVaultId, name = "Diary", owner_id = "u-shot", lock = "pin", pin = VaultPin.hash("2468"), created_at = 2_000L),
        )
        val records = linkedMapOf(
            "locked-entry-1" to CardRecord("locked-entry-1", lockedVaultId, 2_500L, false, 1L, """{"type":"note","title":"Private reflection","tags":[],"content":{"type":"doc"}}"""),
        )
        var seq = 1L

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
