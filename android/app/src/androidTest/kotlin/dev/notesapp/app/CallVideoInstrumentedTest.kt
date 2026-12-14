package dev.notesapp.app

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import android.util.Log
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.notesapp.core.Account
import dev.notesapp.core.SessionInfo
import dev.notesapp.core.Vault
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.webrtc.VideoSink
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

@RunWith(AndroidJUnit4::class)
class CallVideoInstrumentedTest {
    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun fullCallOverlayHostSoloVideoStaysLiveAndAnimatesPixels() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val uiAutomation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val pkg = context.packageName
        uiAutomation.grantRuntimePermission(pkg, Manifest.permission.RECORD_AUDIO)
        uiAutomation.grantRuntimePermission(pkg, Manifest.permission.CAMERA)
        uiAutomation.grantRuntimePermission(pkg, Manifest.permission.BLUETOOTH_CONNECT)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            uiAutomation.grantRuntimePermission(pkg, Manifest.permission.POST_NOTIFICATIONS)
        }

        Settings.init(context)
        Drafts.init(context)
        PlaceNames.init(context)
        Attachments.init(context)
        PhotoPeopleStore.init(context)
        TelegramLiveService.init(context)
        LinkPreviews.init(context)

        val server = LoopbackCallServer()
        val account = Account("acct-1", "demo@test.dev", "Demo", null)
        val sharedVault = Vault(
            id = "v-shared",
            name = "Team",
            owner_id = account.id,
            members = 2,
            role = "owner",
        )
        val model = AppModel(context, server.baseUrl)
        val probeFrames = AtomicInteger(0)
        val probeSink = VideoSink { probeFrames.incrementAndGet() }

        try {
            composeRule.waitUntil(timeoutMillis = 10_000L) { model.phase != AppModel.Phase.loading }
            model.signedIn(SessionInfo(user = account, vaults = listOf(sharedVault)), token = "emu-token")
            composeRule.waitUntil(timeoutMillis = 10_000L) { model.loaded }

            composeRule.setContent {
                NotesTheme {
                    CompositionLocalProvider(LocalModel provides model) {
                        CallOverlayHost()
                    }
                }
            }

            // Start a real solo voice call via CallController + CallForegroundService + SSE
            composeRule.runOnIdle {
                model.calls.startCall(vaultId = "v-shared", kind = "voice")
            }
            composeRule.waitUntil(timeoutMillis = 8_000) {
                model.calls.currentCall != null && model.calls.media.eglContext != null
            }
            Log.i("CallVideoTest", "Solo voice call started; currentCall=${model.calls.currentCall?.id}")
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            composeRule.waitUntil(timeoutMillis = 5_000) {
                nm.activeNotifications.any { it.id == CallForegroundService.ONGOING_NOTIFICATION_ID }
            }
            val callNotif = nm.activeNotifications.first { it.id == CallForegroundService.ONGOING_NOTIFICATION_ID }.notification
            assertTrue("Expected FLAG_ONGOING_EVENT on call notification", (callNotif.flags and Notification.FLAG_ONGOING_EVENT) != 0)
            assertTrue("Expected FLAG_FOREGROUND_SERVICE on call notification", (callNotif.flags and Notification.FLAG_FOREGROUND_SERVICE) != 0)
            assertTrue(
                "Expected upgraded ongoing call channel",
                callNotif.channelId == CallForegroundService.CHANNEL_ONGOING,
            )
            val chan = nm.getNotificationChannel(CallForegroundService.CHANNEL_ONGOING)
            assertTrue("Expected IMPORTANCE_DEFAULT for status bar call chip", chan != null && chan.importance >= NotificationManager.IMPORTANCE_DEFAULT)
            Thread.sleep(800)

            // Tap the real "Camera on" button in CallOverlayHost!
            composeRule.onNodeWithContentDescription("Camera on").performClick()

            composeRule.waitUntil(timeoutMillis = 8_000) {
                model.calls.media.video && model.calls.media.localVideoTrack != null
            }
            val track = model.calls.media.localVideoTrack!!
            track.addSink(probeSink)
            Log.i("CallVideoTest", "Camera on active! notice=${model.calls.media.notice}")

            callVideoDrawnFramesCounter.set(0L)
            var prev = 0
            var prevDrawn = 0L
            val deltas = mutableListOf<Int>()
            val drawnDeltas = mutableListOf<Long>()
            for (sec in 1..12) {
                Thread.sleep(1_000)
                composeRule.waitForIdle()
                val cur = probeFrames.get()
                val curDrawn = callVideoDrawnFramesCounter.get()
                val delta = cur - prev
                val drawnDelta = curDrawn - prevDrawn
                prev = cur
                prevDrawn = curDrawn
                deltas.add(delta)
                drawnDeltas.add(drawnDelta)
                Log.i(
                    "CallVideoTest",
                    "t=${sec}s track=$cur(+$delta) drawn=$curDrawn(+$drawnDelta) video=${model.calls.media.video} notice=${model.calls.media.notice}",
                )
            }
            track.removeSink(probeSink)
            Log.i("CallVideoTest", "Summary trackDeltas=$deltas drawnDeltas=$drawnDeltas")
            val lateFrames = deltas.takeLast(5).sum()
            val lateDrawn = drawnDeltas.takeLast(5).sum()
            assertTrue("Track froze in seconds 8..12! deltas=$deltas", lateFrames > 10)
            assertTrue("TextureView stopped drawing in seconds 8..12! drawnDeltas=$drawnDeltas", lateDrawn > 10)
        } finally {
            runCatching { model.calls.cleanup() }
            runCatching { runBlocking { model.sync?.stop() } }
            runCatching { model.scope.cancel() }
            server.close()
        }
    }
}

private class LoopbackCallServer {
    private val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    private val pool = Executors.newCachedThreadPool()
    @Volatile private var closed = false
    @Volatile private var callPeerId = "p-init"
    @Volatile private var videoOn = false

    val baseUrl: String = "http://127.0.0.1:${server.localPort}"

    init {
        pool.execute {
            while (!closed) {
                val sock = try { server.accept() } catch (_: Exception) { break }
                pool.execute { handle(sock) }
            }
        }
    }

    private fun sessionJson(): String {
        val now = System.currentTimeMillis()
        val obj = jobj(
            "id" to j("call-emu-1"),
            "vaultId" to j("v-shared"),
            "vaultName" to j("Team"),
            "kind" to j("voice"),
            "state" to j("ringing"),
            "createdBy" to j("acct-1"),
            "creatorName" to j("Demo"),
            "createdAt" to j(now),
            "participants" to kotlinx.serialization.json.JsonArray(
                listOf(
                    jobj(
                        "peerId" to j(callPeerId),
                        "userId" to j("acct-1"),
                        "name" to j("Demo"),
                        "state" to j("joined"),
                        "muted" to j(false),
                        "video" to j(videoOn),
                        "screen" to j(false),
                    ),
                ),
            ),
        )
        return json.encodeToString(kotlinx.serialization.json.JsonObject.serializer(), obj)
    }

    private fun handle(sock: Socket) {
        sock.use {
            val inp = BufferedInputStream(it.getInputStream())
            val reqLine = readLine(inp) ?: return
            val parts = reqLine.split(' ')
            if (parts.size < 2) return
            val method = parts[0]
            val path = parts[1].substringBefore('?')
            var contentLength = 0
            while (true) {
                val line = readLine(inp) ?: break
                if (line.isEmpty()) break
                if (line.startsWith("Content-Length:", ignoreCase = true)) {
                    contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
                }
            }
            val bodyBytes = if (contentLength > 0) inp.readNBytes(contentLength) else ByteArray(0)
            val bodyStr = String(bodyBytes)

            val out = it.getOutputStream()
            if (path.endsWith("/events")) {
                val hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n"
                out.write(hdr.toByteArray())
                for (i in 0 until 8) {
                    if (closed) break
                    val ev = "event: state\ndata: ${sessionJson()}\n\n"
                    runCatching {
                        out.write(ev.toByteArray())
                        out.flush()
                    }.onFailure { return }
                    runCatching { Thread.sleep(2_000) }.onFailure { return }
                }
                return
            }

            val respBody = when {
                path == "/api/calls" && method == "POST" -> {
                    Regex("\"peerId\"\\s*:\\s*\"([^\"]+)\"").find(bodyStr)?.groupValues?.get(1)?.let { callPeerId = it }
                    "{\"call\":${sessionJson()}}"
                }
                path == "/api/calls/active" -> "{\"calls\":[${sessionJson()}]}"
                path == "/api/calls/ice" -> "{\"iceServers\":[{\"urls\":[\"stun:stun.l.google.com:19302\"]}]}"
                path.endsWith("/state") -> {
                    if (bodyStr.contains("\"video\":true")) videoOn = true
                    if (bodyStr.contains("\"video\":false")) videoOn = false
                    "{\"call\":${sessionJson()}}"
                }
                path.endsWith("/leave") -> "{\"call\":${sessionJson()}}"
                path.endsWith("/pull") -> "{\"records\":[],\"cursor\":0}"
                path == "/api/me" -> "{\"user\":{\"id\":\"acct-1\",\"email\":\"demo@test.dev\",\"name\":\"Demo\"},\"vaults\":[{\"id\":\"v-shared\",\"name\":\"Team\",\"owner_id\":\"acct-1\",\"members\":2,\"role\":\"owner\"}]}"
                else -> "{}"
            }
            val bytes = respBody.toByteArray()
            val hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
            out.write(hdr.toByteArray())
            out.write(bytes)
            out.flush()
        }
    }

    private fun readLine(inp: InputStream): String? {
        val baos = ByteArrayOutputStream()
        while (true) {
            val b = inp.read()
            if (b < 0) return if (baos.size() == 0) null else baos.toString()
            if (b == '\n'.code) break
            if (b != '\r'.code) baos.write(b)
        }
        return baos.toString()
    }

    fun close() {
        closed = true
        runCatching { server.close() }
        pool.shutdownNow()
    }
}
