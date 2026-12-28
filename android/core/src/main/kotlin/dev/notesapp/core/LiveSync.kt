package dev.notesapp.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL

/** What a stream's `sync` event says is new. */
data class LiveNews(val seq: Long, val comments: Boolean, val changed: Boolean = false)

/**
 * Live message delivery via Server-Sent Events (`/api/sync/events`).
 * Runs while the app is in the foreground, triggering an immediate sync whenever another member writes
 * a card or posts a comment, with gentle backoff when offline or while the sync it starts keeps failing.
 * `onSync` is given what's new (the newest seq the server has for the account, and whether a comment came) and says
 * whether the sync worked.
 */
class LiveSync(
    private val site: String,
    private val token: String,
    private val scope: CoroutineScope,
    private val getCursor: suspend () -> Long,
    private val onSync: suspend (LiveNews) -> Boolean,
    /** Something was read, or marked unread, on one of the account's devices, now or since last heard. Says if it was fetched. */
    private val onReads: suspend () -> Boolean = { true },
) {
    private var job: Job? = null
    @Volatile private var lastComments = 0L
    @Volatile private var lastMark: Long? = null
    /** The account's read mark (`users.read_mark`) as last heard. */
    @Volatile private var lastReads: Long? = null
    /** The open stream, closed by `stop()`: a blocking read doesn't notice its coroutine being cancelled. */
    @Volatile private var open: HttpURLConnection? = null

    fun start() {
        if (job?.isActive == true) return
        job = scope.launch(Dispatchers.IO) { loop() }
    }

    fun stop() {
        job?.cancel()
        job = null
        open?.disconnect()
    }

    /**
     * Has what changed fetched, without holding up the stream. If that fails, the next stream's `hello`, seconds later,
     * has it tried again.
     */
    private fun heardReads(reads: Long) {
        if (reads == lastReads) return
        val before = lastReads
        lastReads = reads
        scope.launch(Dispatchers.IO) {
            if (!onReads() && lastReads == reads) lastReads = before
        }
    }

    private suspend fun loop() {
        var backoffMs = 1_000L
        var failedSyncMs = 1_000L
        // This loop's own job, which `stop()` cancels, not the app's scope, which lives on.
        val context = currentCoroutineContext()
        while (context.isActive) {
            val since = runCatching { getCursor() }.getOrDefault(0L)
            val query = buildString {
                append("since=").append(since)
                if (lastComments > 0L) append("&commentsSince=").append(lastComments)
                lastMark?.let { append("&markSince=").append(it) }
            }
            val url = URL("${site.trimEnd('/')}/api/sync/events?$query")
            var gotDone = false
            var shouldSync = false
            var news = LiveNews(Long.MAX_VALUE, true, changed = true)
            var observedComments = lastComments
            var observedMark = lastMark
            var pendingCommentsAt: Long? = null
            var pendingMark: Long? = null
            var unauthorized = false
            var conn: HttpURLConnection? = null
            try {
                conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    setRequestProperty("Authorization", "Bearer $token")
                    setRequestProperty("Accept", "text/event-stream")
                    connectTimeout = 10_000
                    readTimeout = 35_000
                }
                open = conn
                if (!context.isActive) break
                val code = conn.responseCode
                when (code) {
                    401 -> unauthorized = true
                    200 -> BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                        var currentEvent = ""
                        while (context.isActive) {
                            val line = reader.readLine() ?: break
                            if (line.startsWith("event:")) {
                                currentEvent = line.substring(6).trim()
                            } else if (line.startsWith("data:")) {
                                val raw = line.substring(5).trim()
                                var parsedComments: Long? = null
                                var parsedMark: Long? = null
                                runCatching {
                                    val obj = Json.parseToJsonElement(raw).jsonObject
                                    val comments = obj["comments"].long
                                    val mark = obj["mark"].long
                                    parsedComments = comments
                                    parsedMark = mark
                                    val newComment = comments != null && comments > lastComments
                                    if (currentEvent == "hello" || currentEvent == "reads") obj["reads"].long?.let(::heardReads)
                                    news = LiveNews(obj["seq"].long ?: Long.MAX_VALUE, newComment, obj["changed"].bool == true)
                                }
                                when (currentEvent) {
                                    "hello" -> {
                                        // Buffer baseline watermarks per stream; commit ONLY on `done` or after `onSync` returns true.
                                        parsedComments?.let { if (it > observedComments) observedComments = it }
                                        parsedMark?.let { if (observedMark == null || it > observedMark!!) observedMark = it }
                                    }
                                    "done" -> {
                                        gotDone = true
                                        backoffMs = 1_000L
                                    }
                                    "sync" -> {
                                        shouldSync = true
                                        pendingCommentsAt = parsedComments
                                        pendingMark = parsedMark
                                        backoffMs = 1_000L
                                        break
                                    }
                                }
                            }
                        }
                    }
                }
            } catch (_: Exception) {
                // Network hiccup or cancellation: handled below with backoff.
            } finally {
                conn?.disconnect()
                if (open === conn) open = null
            }

            if (!context.isActive) break
            if (unauthorized) {
                onSync(LiveNews(Long.MAX_VALUE, true, changed = true))
                break
            }
            if (shouldSync) {
                // A sync that fails leaves the cursor behind, so the server would say there's news again straight away.
                if (onSync(news)) {
                    val nextComments = maxOf(observedComments, pendingCommentsAt ?: observedComments)
                    if (nextComments > lastComments) lastComments = nextComments
                    val nextMark = listOfNotNull(observedMark, pendingMark).maxOrNull()
                    if (nextMark != null && (lastMark == null || nextMark > lastMark!!)) lastMark = nextMark
                    failedSyncMs = 1_000L
                    delay(150)
                } else {
                    delay(failedSyncMs)
                    failedSyncMs = minOf(failedSyncMs * 2, 120_000L)
                }
            } else if (gotDone) {
                if (observedComments > lastComments) lastComments = observedComments
                observedMark?.let { if (lastMark == null || it > lastMark!!) lastMark = it }
                delay(250)
            } else {
                delay(backoffMs)
                backoffMs = minOf(backoffMs * 2, 300_000L)
            }
        }
    }
}
