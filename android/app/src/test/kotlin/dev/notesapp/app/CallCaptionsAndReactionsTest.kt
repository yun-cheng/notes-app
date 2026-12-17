package dev.notesapp.app

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlin.math.PI
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * End-to-end tests for Android live call caption streaming (`CallCaptionStreamClient` over real OkHttp WebSocket)
 * and anti-aliased 48 kHz -> 16 kHz mic resampling (`downsampleMonoTo16k`).
 */
class CallCaptionsAndReactionsTest {

    @Test
    fun streamClient_streamsPcm_joinsCjkAndEnglishSegments_andReconnectsBeforeFallback() {
        val receivedAuth = CopyOnWriteArrayList<String>()
        val receivedPcmBytes = AtomicInteger(0)
        val connectCount = AtomicInteger(0)
        val pcmArrivedLatch = CountDownLatch(1)
        val reconnectedLatch = CountDownLatch(1)

        val server = ServerSocket(0)
        val port = server.localPort
        val serverThread = thread(isDaemon = true) {
            try {
                // Connection #1: verify Bearer auth, receive real binary PCM, stream CJK interim -> final, then drop cleanly to test reconnect.
                server.accept().use { sock ->
                    val connNum = connectCount.incrementAndGet()
                    assertEquals(1, connNum)
                    val input = BufferedInputStream(sock.getInputStream())
                    val output = sock.getOutputStream()
                    val headers = readHttpHeaders(input)
                    receivedAuth.add(headers["authorization"].orEmpty())
                    val key = headers["sec-websocket-key"] ?: error("Missing Sec-WebSocket-Key")
                    writeWsHandshake(output, key)

                    // Wait for binary PCM frame from OkHttp client
                    val frame = readClientWsFrame(input)
                    assertEquals(0x2, frame.opcode)
                    receivedPcmBytes.addAndGet(frame.payload.size)
                    pcmArrivedLatch.countDown()

                    // Send Deepgram Nova-3 CJK sequence: interim -> is_final(part 1) -> speech_final(part 2)
                    writeServerTextFrame(
                        output,
                        """{"type":"Results","is_final":false,"speech_final":false,"channel":{"detected_language":"zh","alternatives":[{"transcript":"今天"}]}}""",
                    )
                    writeServerTextFrame(
                        output,
                        """{"type":"Results","is_final":true,"speech_final":false,"channel":{"detected_language":"zh","alternatives":[{"transcript":"今天下午"}]}}""",
                    )
                    writeServerTextFrame(
                        output,
                        """{"type":"Results","is_final":true,"speech_final":true,"channel":{"detected_language":"zh","alternatives":[{"transcript":"三点开会"}]}}""",
                    )
                    Thread.sleep(150)
                    // Simulate a mid-call network drop -> client should auto-reconnect rather than fall back to Whisper.
                }

                // Connection #2: verify automatic reconnect succeeds and streams English multi-segment sentence!
                server.accept().use { sock ->
                    connectCount.incrementAndGet()
                    val input = BufferedInputStream(sock.getInputStream())
                    val output = sock.getOutputStream()
                    val headers = readHttpHeaders(input)
                    val key = headers["sec-websocket-key"] ?: error("Missing Sec-WebSocket-Key")
                    writeWsHandshake(output, key)
                    reconnectedLatch.countDown()

                    writeServerTextFrame(
                        output,
                        """{"type":"Results","is_final":true,"speech_final":false,"channel":{"detected_language":"en","alternatives":[{"transcript":"Let's meet"}]}}""",
                    )
                    writeServerTextFrame(
                        output,
                        """{"type":"Results","is_final":true,"speech_final":true,"channel":{"detected_language":"en","alternatives":[{"transcript":"at three."}]}}""",
                    )
                    Thread.sleep(300)
                }
            } catch (_: Throwable) {
                // Socket closed during teardown.
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val transcripts = CopyOnWriteArrayList<Triple<String, String?, Boolean>>()
        val cjkFinalLatch = CountDownLatch(1)
        val enFinalLatch = CountDownLatch(1)
        val fallbackCount = AtomicInteger(0)

        val client = CallCaptionStreamClient(
            url = "ws://127.0.0.1:$port/api/calls/call-1/transcribe/stream?lang=zh",
            bearerToken = "test-bearer-token",
            scope = scope,
            onTranscript = { _, text, lang, isFinal ->
                transcripts.add(Triple(text, lang, isFinal))
                if (isFinal && text == "今天下午三点开会") cjkFinalLatch.countDown()
                if (isFinal && text == "Let's meet at three.") enFinalLatch.countDown()
            },
            onFallback = { fallbackCount.incrementAndGet() },
        )

        try {
            client.start()
            // Wait until connection opens and send a 100ms 16 kHz Int16 PCM frame (3200 bytes)
            val pcm = ByteArray(3200) { (it % 127).toByte() }
            val deadline = System.currentTimeMillis() + 5_000L
            while (pcmArrivedLatch.count > 0 && System.currentTimeMillis() < deadline) {
                client.sendPcm(pcm)
                Thread.sleep(40)
            }

            assertTrue("Expected binary PCM frame to arrive at WS server", pcmArrivedLatch.await(3, TimeUnit.SECONDS))
            assertTrue("Expected CJK final sentence without stray space", cjkFinalLatch.await(5, TimeUnit.SECONDS))
            assertTrue("Expected automatic reconnect on mid-call drop", reconnectedLatch.await(5, TimeUnit.SECONDS))
            assertTrue("Expected English final sentence with space", enFinalLatch.await(5, TimeUnit.SECONDS))

            assertEquals("Bearer test-bearer-token", receivedAuth.firstOrNull())
            assertTrue("Expected >= 3200 PCM bytes", receivedPcmBytes.get() >= 3200)
            assertEquals("Mid-call reconnect should not trigger batch Whisper fallback", 0, fallbackCount.get())
            assertTrue("Expected interim transcript before final", transcripts.any { !it.third && it.first == "今天" })
            assertTrue("Expected joined CJK final", transcripts.any { it.third && it.first == "今天下午三点开会" && it.second == "zh" })
            assertTrue("Expected joined English final", transcripts.any { it.third && it.first == "Let's meet at three." && it.second == "en" })
        } finally {
            client.close()
            scope.cancel()
            runCatching { server.close() }
            serverThread.join(1_000)
        }
    }

    @Test
    fun streamClient_fallsBackImmediatelyOnHandshake502() {
        val server = ServerSocket(0)
        val port = server.localPort
        val serverThread = thread(isDaemon = true) {
            runCatching {
                server.accept().use { sock ->
                    readHttpHeaders(BufferedInputStream(sock.getInputStream()))
                    val resp = "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    sock.getOutputStream().write(resp.toByteArray(StandardCharsets.US_ASCII))
                    sock.getOutputStream().flush()
                }
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val fallbackLatch = CountDownLatch(1)
        val client = CallCaptionStreamClient(
            url = "ws://127.0.0.1:$port/api/calls/call-1/transcribe/stream",
            bearerToken = "tok",
            scope = scope,
            onTranscript = { _, _, _, _ -> },
            onFallback = { fallbackLatch.countDown() },
        )
        try {
            client.start()
            assertTrue("Expected immediate fallback on 502 handshake", fallbackLatch.await(5, TimeUnit.SECONDS))
        } finally {
            client.close()
            scope.cancel()
            runCatching { server.close() }
            serverThread.join(1_000)
        }
    }

    @Test
    fun downsampleMonoTo16k_preservesVoiceAndAttenuatesHighFreqAliasing() {
        val sr = 48_000
        val n = sr / 10 // 100 ms = 4800 samples -> 1600 samples at 16 kHz
        val voice1k = FloatArray(n) { i -> sin(2.0 * PI * 1_000.0 * i / sr).toFloat() }
        val alias16k = FloatArray(n) { i -> sin(2.0 * PI * 16_000.0 * i / sr).toFloat() }

        val outVoice = downsampleMonoTo16k(voice1k, sr)
        val outAlias = downsampleMonoTo16k(alias16k, sr)

        assertEquals(1600, outVoice.size)
        assertEquals(1600, outAlias.size)
        val rmsVoice = sqrt(outVoice.map { (it * it).toDouble() }.average())
        val rmsAlias = sqrt(outAlias.map { (it * it).toDouble() }.average())
        assertTrue("Expected 1 kHz voice preserved (rms=$rmsVoice)", rmsVoice > 0.65)
        assertTrue("Expected 16 kHz aliasing tone nulled by 3-sample box average (rms=$rmsAlias)", rmsAlias < 0.05)
    }

    private data class WsFrame(val opcode: Int, val payload: ByteArray)

    private fun readHttpHeaders(input: BufferedInputStream): Map<String, String> {
        val buf = ByteArrayOutputStream()
        var state = 0
        while (true) {
            val b = input.read()
            if (b < 0) break
            buf.write(b)
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> break
                else -> 0
            }
        }
        val text = buf.toString(StandardCharsets.US_ASCII.name())
        val map = LinkedHashMap<String, String>()
        for (line in text.split("\r\n").drop(1)) {
            val idx = line.indexOf(':')
            if (idx > 0) {
                map[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
            }
        }
        return map
    }

    private fun writeWsHandshake(output: OutputStream, clientKey: String) {
        val sha1 = MessageDigest.getInstance("SHA-1")
            .digest((clientKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(StandardCharsets.US_ASCII))
        val accept = Base64.getEncoder().encodeToString(sha1)
        val resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n"
        output.write(resp.toByteArray(StandardCharsets.US_ASCII))
        output.flush()
    }

    private fun readClientWsFrame(input: BufferedInputStream): WsFrame {
        val b0 = input.read()
        val b1 = input.read()
        val opcode = b0 and 0x0F
        val masked = (b1 and 0x80) != 0
        var len = (b1 and 0x7F).toLong()
        if (len == 126L) {
            len = ((input.read() shl 8) or input.read()).toLong()
        } else if (len == 127L) {
            len = 0L
            repeat(8) { len = (len shl 8) or input.read().toLong() }
        }
        val mask = ByteArray(4)
        if (masked) {
            var read = 0
            while (read < 4) read += input.read(mask, read, 4 - read)
        }
        val payload = ByteArray(len.toInt())
        var off = 0
        while (off < payload.size) {
            val n = input.read(payload, off, payload.size - off)
            if (n < 0) break
            off += n
        }
        if (masked) {
            for (i in payload.indices) {
                payload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
            }
        }
        return WsFrame(opcode, payload)
    }

    private fun writeServerTextFrame(output: OutputStream, text: String) {
        val data = text.toByteArray(StandardCharsets.UTF_8)
        output.write(0x81) // FIN + text opcode
        when {
            data.size < 126 -> output.write(data.size)
            data.size < 65536 -> {
                output.write(126)
                output.write((data.size ushr 8) and 0xFF)
                output.write(data.size and 0xFF)
            }
            else -> error("Frame too large")
        }
        output.write(data)
        output.flush()
    }
}
