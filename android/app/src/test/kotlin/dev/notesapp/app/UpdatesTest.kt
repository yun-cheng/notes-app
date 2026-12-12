package dev.notesapp.app

import android.app.Application
import android.content.Context
import android.os.Build
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.AppUpdate
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class UpdatesTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var updatesDir: File
    private var downloadServer: UpdateHttpStub? = null
    private var apiServer: FakeNotesHttpServer? = null
    private var model: AppModel? = null

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        Updates.resetForTest()
        updatesDir = File(context.cacheDir, "updates_test_${System.nanoTime()}").apply { mkdirs() }
    }

    @After
    fun tearDown() {
        Updates.resetForTest()
        downloadServer?.close()
        downloadServer = null
        model?.let { m -> apiServer?.let { s -> NotesUiTestEnv.tearDown(m, s) } }
        updatesDir.deleteRecursively()
    }

    @Test
    fun downloadToCacheResumesWithRangeAcrossRedirectAndDrops() = runBlocking {
        val payload = ByteArray(256 * 1024) { ((it * 31) and 0xFF).toByte() }
        val sha = sha256(payload)
        val receivedRanges = mutableListOf<String?>()
        var cdnCalls = 0
        val srv = UpdateHttpStub { path, headers, sock ->
            when (path) {
                "/release.apk" -> writeResponse(sock, "302 Found", listOf("Location" to "/cdn/notes.apk"))
                "/cdn/notes.apk" -> {
                    cdnCalls++
                    val range = headers["range"]
                    receivedRanges += range
                    if (cdnCalls == 1) {
                        val split = 90_000
                        val out = sock.getOutputStream()
                        out.write("HTTP/1.1 200 OK\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n".toByteArray())
                        out.write(payload, 0, split)
                        out.flush()
                        sock.close()
                    } else {
                        val start = range?.removePrefix("bytes=")?.removeSuffix("-")?.toIntOrNull() ?: 0
                        val len = payload.size - start
                        val out = sock.getOutputStream()
                        out.write(
                            ("HTTP/1.1 206 Partial Content\r\n" +
                                "Content-Range: bytes $start-${payload.size - 1}/${payload.size}\r\n" +
                                "Content-Length: $len\r\nConnection: close\r\n\r\n").toByteArray()
                        )
                        out.write(payload, start, len)
                        out.flush()
                    }
                }
            }
        }
        downloadServer = srv

        val update = AppUpdate("2026.12.11", 9999, "${srv.baseUrl}/release.apk", payload.size.toLong(), sha)
        val progressEvents = mutableListOf<Pair<Long, String?>>()
        val file = Updates.downloadToCache(update, updatesDir, allowHttp = true) { done, _, detail ->
            progressEvents += done to detail
        }

        assertEquals(2, cdnCalls)
        assertEquals(listOf(null, "bytes=90000-"), receivedRanges)
        assertEquals(payload.size.toLong(), file.length())
        assertTrue(payload.contentEquals(file.readBytes()))
        assertFalse(File(updatesDir, "${file.name}.part").exists())
        assertTrue(progressEvents.any { it.second != null })
        assertEquals(payload.size.toLong(), progressEvents.last().first)
    }

    @Test
    fun downloadToCacheRestartsCleanlyWhenServerIgnoresRange() = runBlocking {
        val payload = ByteArray(120 * 1024) { ((it * 17) and 0xFF).toByte() }
        val sha = sha256(payload)
        File(updatesDir, "notes-9998.apk.part").writeBytes(ByteArray(32_000) { 0x5A })

        val srv = UpdateHttpStub { _, _, sock ->
            val out = sock.getOutputStream()
            out.write("HTTP/1.1 200 OK\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n".toByteArray())
            out.write(payload)
            out.flush()
        }
        downloadServer = srv

        val update = AppUpdate("2026.12.11", 9998, "${srv.baseUrl}/notes.apk", payload.size.toLong(), sha)
        val file = Updates.downloadToCache(update, updatesDir, allowHttp = true)

        assertTrue(payload.contentEquals(file.readBytes()))
    }

    @Test
    fun downloadToCacheRejectsBadShaAndReusesVerifiedFile() = runBlocking {
        val payload = ByteArray(64 * 1024) { it.toByte() }
        val goodSha = sha256(payload)
        val badSha = "0".repeat(64)
        var calls = 0
        val srv = UpdateHttpStub { _, _, sock ->
            calls++
            val out = sock.getOutputStream()
            out.write("HTTP/1.1 200 OK\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n".toByteArray())
            out.write(payload)
            out.flush()
        }
        downloadServer = srv

        assertFailsWith<IOException> {
            Updates.downloadToCache(AppUpdate("2026.12.11", 9997, "${srv.baseUrl}/notes.apk", payload.size.toLong(), badSha), updatesDir, allowHttp = true)
        }
        assertFalse(File(updatesDir, "notes-9997.apk").exists())
        assertFalse(File(updatesDir, "notes-9997.apk.part").exists())

        val callsBeforeCache = calls
        val cached = File(updatesDir, "notes-9996.apk").apply { writeBytes(payload) }
        val resolved = Updates.downloadToCache(AppUpdate("2026.12.11", 9996, "${srv.baseUrl}/notes.apk", payload.size.toLong(), goodSha), updatesDir, allowHttp = true)
        assertEquals(cached.absolutePath, resolved.absolutePath)
        assertEquals(callsBeforeCache, calls)
    }

    @Test
    fun updateBannerAllowsCancellingInProgressDownload() {
        val payload = ByteArray(512 * 1024) { 7 }
        val sha = sha256(payload)
        val firstChunkSent = CountDownLatch(1)
        val releaseServer = CountDownLatch(1)
        lateinit var srv: UpdateHttpStub
        srv = UpdateHttpStub { path, _, sock ->
            if (path == "/android.json") {
                val json = """{"version":"2099.1.1","code":999999,"url":"${srv.baseUrl}/notes.apk","size":${payload.size},"sha256":"$sha"}"""
                val out = sock.getOutputStream()
                out.write("HTTP/1.1 200 OK\r\nContent-Length: ${json.toByteArray().size}\r\nConnection: close\r\n\r\n$json".toByteArray())
                out.flush()
            } else {
                val out = sock.getOutputStream()
                out.write("HTTP/1.1 200 OK\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n".toByteArray())
                out.write(payload, 0, 131_072)
                out.flush()
                firstChunkSent.countDown()
                releaseServer.await(5, TimeUnit.SECONDS)
            }
        }
        downloadServer = srv

        val fakeApi = FakeNotesHttpServer()
        apiServer = fakeApi
        val m = NotesUiTestEnv.createModel(context, fakeApi)
        model = m

        if (Build.VERSION.SDK_INT >= 26) {
            Shadows.shadowOf(context.packageManager).setCanRequestPackageInstalls(true)
        }

        runBlocking { Updates.check(context, asked = false, manifestUrl = "${srv.baseUrl}/android.json") }
        assertNotNull(Updates.found)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    UpdateBanner(androidx.compose.ui.unit.Dp(0f))
                }
            }
        }

        composeRule.onNodeWithText("Update").assertIsDisplayed()
        val installJob = m.scope.launch(Dispatchers.Main) {
            try {
                Updates.install(context, manifestUrl = "${srv.baseUrl}/android.json")
            } catch (_: CancellationException) {
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule, 10_000L) { firstChunkSent.count == 0L }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Cancel").assertIsDisplayed().performClick()
        releaseServer.countDown()
        NotesUiTestEnv.waitUntilUi(composeRule, 10_000L) { installJob.isCompleted }
        composeRule.waitForIdle()

        assertEquals(Updates.Step.idle, Updates.step)
        assertNull(Updates.said)
        composeRule.onNodeWithText("Update").assertIsDisplayed()
    }

    private fun writeResponse(sock: Socket, status: String, headers: List<Pair<String, String>>) {
        val sb = StringBuilder("HTTP/1.1 $status\r\nContent-Length: 0\r\nConnection: close\r\n")
        for ((k, v) in headers) sb.append("$k: $v\r\n")
        sb.append("\r\n")
        sock.getOutputStream().write(sb.toString().toByteArray())
        sock.getOutputStream().flush()
    }

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private class UpdateHttpStub(
        private val handler: (path: String, headers: Map<String, String>, sock: Socket) -> Unit,
    ) : AutoCloseable {
        private val serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val pool = Executors.newCachedThreadPool()
        @Volatile private var closed = false
        val baseUrl: String = "http://127.0.0.1:${serverSocket.localPort}"

        init {
            Thread {
                while (!closed) {
                    val sock = runCatching { serverSocket.accept() }.getOrNull() ?: break
                    if (closed) {
                        runCatching { sock.close() }
                        break
                    }
                    runCatching {
                        pool.submit {
                            try {
                                sock.use { s ->
                                    val input = BufferedInputStream(s.getInputStream())
                                    val headerBytes = ByteArrayOutputStream()
                                    var match = 0
                                    while (true) {
                                        val b = input.read()
                                        if (b < 0) return@use
                                        headerBytes.write(b)
                                        val ch = b.toChar()
                                        match = when {
                                            match == 0 && ch == '\r' -> 1
                                            match == 1 && ch == '\n' -> 2
                                            match == 2 && ch == '\r' -> 3
                                            match == 3 && ch == '\n' -> 4
                                            ch == '\r' -> 1
                                            else -> 0
                                        }
                                        if (match == 4) break
                                    }
                                    val lines = headerBytes.toString("UTF-8").split("\r\n")
                                    val reqPath = lines.firstOrNull()?.split(" ")?.getOrNull(1) ?: "/"
                                    val headers = mutableMapOf<String, String>()
                                    for (line in lines.drop(1)) {
                                        val idx = line.indexOf(':')
                                        if (idx > 0) headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                                    }
                                    handler(reqPath, headers, s)
                                }
                            } catch (_: Exception) {
                            }
                        }
                    }.onFailure { runCatching { sock.close() } }
                }
            }.apply { isDaemon = true; start() }
        }

        override fun close() {
            closed = true
            runCatching { serverSocket.close() }
            pool.shutdownNow()
        }
    }
}
