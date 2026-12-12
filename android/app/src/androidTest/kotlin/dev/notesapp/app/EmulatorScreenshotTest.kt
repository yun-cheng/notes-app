package dev.notesapp.app

import android.app.UiAutomation
import android.content.Context
import android.graphics.Bitmap
import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.notesapp.core.Account
import dev.notesapp.core.CardLocation
import dev.notesapp.core.CardRecord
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
        val pages = listOf<Triple<String, Long, () -> Unit>>(
            Triple("journal", photoSettleMs) { m.addingAccount = false; m.openEntry = null; m.page = Page.Journal(StreamFilter(vaultId = mainVault)) },
            Triple("board", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Journal(StreamFilter(vaultId = mainVault, board = "state")) },
            Triple("calendar", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Calendar() },
            Triple("timeline", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Timeline() },
            Triple("photos", if (liveDemo) 1_800L else 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Photos() },
            Triple("links", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Links() },
            Triple("files", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Files() },
            Triple("map", 2_000L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Map() },
            Triple("spaces", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Vaults },
            Triple("tags", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Tags },
            Triple("search", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Search },
            Triple("trash", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Trash() },
            Triple("history", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.History() },
            Triple("settings", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Settings },
            Triple("locked-space", 600L) { m.addingAccount = false; m.openEntry = null; m.page = Page.Journal(StreamFilter(vaultId = lockedVaultId)) },
            Triple("entry-sheet", if (liveDemo) 1_400L else 700L) { m.addingAccount = false; m.page = Page.Journal(StreamFilter(vaultId = mainVault)); m.openEntry = sampleNoteId },
            Triple("sign-in", 600L) { m.openEntry = null; m.addingAccount = true },
        )

        val uiAutomation = InstrumentationRegistry.getInstrumentation().uiAutomation
        var saved = 0
        for (theme in listOf("light", "dark")) {
            Log.i("EmuShots", "Switching theme=$theme")
            composeRule.runOnUiThread { Settings.themeAs(theme) }
            pumpFrames(400L)
            val variantDir = File(outRoot, "$variantPrefix-$theme").apply { mkdirs() }
            for ((screenId, settleMs, navigate) in pages) {
                Log.i("EmuShots", "Capturing $variantPrefix-$theme/$screenId")
                composeRule.runOnUiThread {
                    m.toast = null
                    navigate()
                }
                pumpFrames(settleMs)
                composeRule.runOnUiThread { m.toast = null }
                pumpFrames(200L)
                var shot: Bitmap? = null
                repeat(3) {
                    if (shot == null) {
                        shot = uiAutomation.takeScreenshot()
                        if (shot == null) Thread.sleep(250L)
                    }
                }
                val bmp = requireNotNull(shot) { "uiAutomation.takeScreenshot() returned null for $variantPrefix-$theme/$screenId" }
                FileOutputStream(File(variantDir, "$screenId.png")).use { out ->
                    bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
                }
                bmp.recycle()
                saved++
            }
            val journalBytes = File(variantDir, "journal.png").readBytes()
            val settingsBytes = File(variantDir, "settings.png").readBytes()
            assertTrue(
                "Expected distinct screenshots for $variantPrefix-$theme/journal.png vs settings.png",
                !journalBytes.contentEquals(settingsBytes),
            )
        }
        assertEquals("Expected all light+dark emulator screenshots to be written", pages.size * 2, saved)

        // UTP uninstalls the debug APK after connectedDebugAndroidTest finishes, which removes
        // /sdcard/Android/data/<pkg>/. Copy the captured PNGs into /data/local/tmp so `adb pull`
        // can reliably fetch them after Gradle exits.
        val exportDir = "/data/local/tmp/notes-screenshots"
        execShell(uiAutomation, "rm -rf $exportDir")
        execShell(uiAutomation, "mkdir -p $exportDir")
        execShell(uiAutomation, "cp -r ${outRoot.absolutePath}/. $exportDir/")
        val exported = execShell(uiAutomation, "ls -R $exportDir")
        assertTrue(
            "Expected screenshots copied from ${outRoot.absolutePath} to $exportDir, got:\n$exported",
            exported.contains("journal.png"),
        )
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
