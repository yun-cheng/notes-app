package dev.notesapp.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL

/**
 * Live message delivery via Server-Sent Events (`/api/sync/events`).
 * Runs while the app is in the foreground, triggering an immediate sync whenever another member writes
 * a card or posts a comment, with gentle backoff when offline.
 */
class LiveSync(
    private val site: String,
    private val token: String,
    private val scope: CoroutineScope,
    private val getCursor: suspend () -> Long,
    private val onSync: suspend () -> Unit,
) {
    private var job: Job? = null
    @Volatile private var lastComments = 0L

    fun start() {
        if (job?.isActive == true) return
        job = scope.launch(Dispatchers.IO) { loop() }
    }

    fun stop() {
        job?.cancel()
        job = null
    }

    private suspend fun loop() {
        var backoffMs = 1_000L
        while (scope.isActive) {
            val since = runCatching { getCursor() }.getOrDefault(0L)
            val query = buildString {
                append("since=").append(since)
                if (lastComments > 0L) append("&commentsSince=").append(lastComments)
            }
            val url = URL("${site.trimEnd('/')}/api/sync/events?$query")
            var gotHello = false
            var shouldSync = false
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
                val code = conn.responseCode
                if (code == 401) {
                    unauthorized = true
                } else if (code == 200) {
                    BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                        var currentEvent = ""
                        while (scope.isActive) {
                            val line = reader.readLine() ?: break
                            if (line.startsWith("event:")) {
                                currentEvent = line.substring(6).trim()
                            } else if (line.startsWith("data:")) {
                                val raw = line.substring(5).trim()
                                runCatching {
                                    val obj = Json.parseToJsonElement(raw).jsonObject
                                    val comments = obj["comments"].long ?: 0L
                                    if (comments > lastComments) lastComments = comments
                                }
                                if (currentEvent == "hello") {
                                    gotHello = true
                                    backoffMs = 1_000L
                                } else if (currentEvent == "sync") {
                                    shouldSync = true
                                    backoffMs = 1_000L
                                    break
                                }
                            }
                        }
                    }
                }
            } catch (_: Exception) {
                // Network hiccup or cancellation: handled below with backoff.
            } finally {
                conn?.disconnect()
            }

            if (!scope.isActive) break
            if (unauthorized) {
                onSync()
                break
            }
            if (shouldSync) {
                onSync()
                delay(150)
            } else if (gotHello) {
                delay(250)
            } else {
                delay(backoffMs)
                backoffMs = minOf(backoffMs * 2, 15_000L)
            }
        }
    }
}
