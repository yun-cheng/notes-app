package dev.notesapp.core

import kotlinx.serialization.json.JsonArray
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CallsTest {
    @Test
    fun `normalizeCallInfo validates fields and strips invalid values`() {
        val raw = jobj(
            "kind" to j("video"),
            "group" to j(true),
            "outcome" to j("answered"),
            "duration" to j(95.4),
            "callId" to j("call-1"),
            "participants" to jstrings(listOf("Alice", "Bob")),
        )
        val info = Calls.normalizeCallInfo(raw)
        assertNotNull(info)
        assertEquals("video", info.kind)
        assertTrue(info.group)
        assertEquals("answered", info.outcome)
        assertEquals(95, info.duration)
        assertEquals(listOf("Alice", "Bob"), info.participants)

        assertNull(Calls.normalizeCallInfo(jobj("kind" to j("voice"), "outcome" to j("invalid"))))
    }

    @Test
    fun `callPresentation formats 1-on-1 and group calls cleanly`() {
        val missed = Calls.callPresentation(CallInfo("voice", "missed"), outgoing = false)
        assertEquals("Missed voice call", missed.title)
        assertEquals("Tap to call back", missed.subtitle)
        assertTrue(missed.missed)

        val unanswered = Calls.callPresentation(CallInfo("video", "missed"), outgoing = true)
        assertEquals("Unanswered video call", unanswered.title)
        assertFalse(unanswered.missed)

        val answered = Calls.callPresentation(CallInfo("voice", "answered", duration = 125), outgoing = true)
        assertEquals("Outgoing voice call", answered.title)
        assertEquals("2 min 5 s", answered.subtitle)

        val group = Calls.callPresentation(
            CallInfo("video", "answered", group = true, duration = 3660, participants = listOf("A", "B", "C")),
            outgoing = false,
        )
        assertEquals("Group video call", group.title)
        assertEquals("1 h 1 min · 3 people", group.subtitle)
    }

    @Test
    fun `deriveCallSafetyEmojis is deterministic and order-independent`() {
        val fpA = "sha-256 AA:BB:CC:11:22"
        val fpB = "sha-256 99:88:77:66:55"
        val e1 = Calls.deriveCallSafetyEmojis(fpA, fpB)
        val e2 = Calls.deriveCallSafetyEmojis(fpB, fpA.uppercase())
        assertEquals(4, e1.size)
        assertEquals(e1, e2)
        assertTrue(e1.all { it in Calls.SAFETY_EMOJIS })
    }

    @Test
    fun `extractSdpFingerprint and parseCallToken extract accurately`() {
        val sdp = "v=0\r\na=fingerprint:sha-256 12:34:AB:CD\r\na=setup:actpass\r\n"
        assertEquals("sha-256 12:34:AB:CD", Calls.extractSdpFingerprint(sdp))
        assertEquals("tok_abc12345", Calls.parseCallToken("https://notes.example.com/call/tok_abc12345"))
        assertEquals("tok_abc12345", Calls.parseCallToken("notesapp://call/tok_abc12345"))
        assertNull(Calls.parseCallToken("https://notes.example.com/journal/123"))
    }

    @Test
    fun `IceServerEntry urlList accepts both string and array`() {
        val single = IceServerEntry(j("stun:stun.cloudflare.com:3478"))
        val multi = IceServerEntry(JsonArray(listOf(j("turn:a:3478"), j("turns:b:5349"))))
        assertEquals(listOf("stun:stun.cloudflare.com:3478"), single.urlList)
        assertEquals(listOf("turn:a:3478", "turns:b:5349"), multi.urlList)
    }

    @Test
    fun `buildCallInfo summarizes answered session into CallInfo`() {
        val session = CallSession(
            id = "s1",
            vaultId = "v1",
            kind = "video",
            mode = "group",
            createdBy = "u1",
            creatorName = "Alice",
            state = "ended",
            createdAt = 1000L,
            answeredAt = 2000L,
            endedAt = 65_000L,
            participants = listOf(
                CallParticipant("u1", "p1", "Alice", state = "left"),
                CallParticipant("u2", "p2", "Bob", state = "left"),
            ),
        )
        val info = Calls.buildCallInfo(session)
        assertEquals("s1", info.callId)
        assertEquals("video", info.kind)
        assertTrue(info.group)
        assertEquals("answered", info.outcome)
        assertEquals(63, info.duration)
        assertEquals(listOf("Alice", "Bob"), info.participants)
    }

    @Test
    fun `CallSession and PublicCallSession decode host controls and waiting room fields`() {
        val raw = """
            {
              "id": "c-host",
              "vaultId": "v1",
              "vaultName": "Team",
              "kind": "video",
              "mode": "group",
              "createdBy": "u1",
              "creatorName": "Alice",
              "state": "active",
              "createdAt": 1000,
              "locked": true,
              "waitingRoom": true,
              "coHosts": ["u2"],
              "participants": [
                {"userId":"u1","peerId":"p1","name":"Alice","state":"joined","muted":false,"video":true,"screen":false,"joinedAt":1000,"lastSeen":1000},
                {"userId":"guest:g1","peerId":"g1","name":"Eve","isGuest":true,"state":"waiting","muted":false,"video":false,"screen":false,"joinedAt":1005,"lastSeen":1005}
              ]
            }
        """.trimIndent()
        val decoded = json.decodeFromString(CallSession.serializer(), raw)
        assertTrue(decoded.locked)
        assertTrue(decoded.waitingRoom)
        assertEquals(listOf("u2"), decoded.coHosts)
        assertEquals(setOf("p1"), decoded.joinedPeerIds)
        assertEquals(listOf("g1"), decoded.waitingParticipants.map { it.peerId })

        val pubRaw = """
            {
              "id": "c-host",
              "kind": "video",
              "mode": "group",
              "hostName": "Alice",
              "state": "active",
              "createdAt": 1000,
              "locked": true,
              "waitingRoom": true,
              "joinedCount": 2,
              "participants": []
            }
        """.trimIndent()
        val pub = json.decodeFromString(PublicCallSession.serializer(), pubRaw)
        assertTrue(pub.locked)
        assertTrue(pub.waitingRoom)
        assertEquals(2, pub.joinedCount)
    }

    @Test
    fun `TelegramImport maps phone_call and group_call service events into structured CallInfo`() {
        val chat = TelegramChat(
            id = "c1",
            name = "Bob",
            type = "personal_chat",
            messages = listOf(
                jobj(
                    "id" to j(1L),
                    "type" to j("service"),
                    "date_unixtime" to j(1_700_000_000L),
                    "actor" to j("Bob"),
                    "actor_id" to j("user2"),
                    "action" to j("phone_call"),
                    "video" to j(true),
                    "duration_seconds" to j(45L),
                ),
                jobj(
                    "id" to j(2L),
                    "type" to j("service"),
                    "date_unixtime" to j(1_700_000_100L),
                    "actor" to j("Bob"),
                    "actor_id" to j("user2"),
                    "action" to j("group_call"),
                    "duration" to j(120L),
                ),
            ),
        )
        val msgs = TelegramImport.messages(chat, me = "user1", account = CardAuthor("u1", "Me"))
        assertEquals(2, msgs.size)
        assertFalse(msgs[0].service)
        assertEquals(CallInfo(kind = "video", outcome = "answered", duration = 45), msgs[0].call)
        assertFalse(msgs[1].service)
        assertEquals(CallInfo(kind = "video", outcome = "answered", group = true, duration = 120), msgs[1].call)
    }

    @Test
    fun `Trail plainRequest redacts call invite tokens`() {
        assertEquals("/public/calls/[token]/events", Trail.plainRequest("/public/calls/secret_tok_98765/events?peer=p1"))
        assertEquals("/call/[token]", Trail.plainRequest("/call/secret_tok_98765"))
    }

    @Test
    fun `CallEventStream invokes onFatalClose on 410 and exits without looping`() {
        val server = com.sun.net.httpserver.HttpServer.create(java.net.InetSocketAddress("127.0.0.1", 0), 0)
        val hits = java.util.concurrent.atomic.AtomicInteger(0)
        server.createContext("/api/calls/c1/events") { ex ->
            hits.incrementAndGet()
            ex.sendResponseHeaders(410, -1)
            ex.close()
        }
        server.start()
        try {
            val closedCode = java.util.concurrent.CompletableFuture<Int>()
            val scope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.IO)
            val stream = CallEventStream.forMember(
                site = "http://127.0.0.1:${server.address.port}",
                token = "tok",
                callId = "c1",
                peerId = "p1",
                scope = scope,
                onState = {},
                onSignal = {},
                onFatalClose = { code -> closedCode.complete(code) },
            )
            stream.start()
            assertEquals(410, closedCode.get(5, java.util.concurrent.TimeUnit.SECONDS))
            Thread.sleep(150)
            assertEquals(1, hits.get())
            stream.stop()
        } finally {
            server.stop(0)
        }
    }
}
