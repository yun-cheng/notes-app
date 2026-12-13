package dev.notesapp.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLEncoder
import java.time.Instant
import java.util.UUID

/**
 * Privacy-first product analytics & crash reporting for Android (`platform = "android"`).
 *
 * Mirrors the web client's strict privacy contract:
 * - Only fixed allowlisted event names, parameterized route templates, and scrubbed error metadata are sent.
 * - Never includes note text, titles, search terms, space names, emails, or raw entity IDs.
 * - Sends batched first-party rollups to `/api/telemetry/events` and `/api/telemetry/errors`, and optionally
 *   forwards cookieless events to PostHog (`/batch/`) and errors-only envelopes to Sentry when configured via `/api/config`.
 */

@Serializable
data class TelemetryConfig(
    val posthogKey: String? = null,
    val posthogHost: String = "https://us.i.posthog.com",
    val sentryDsn: String? = null,
)

@Serializable
data class TelemetryEvent(
    val event: String,
    val route: String? = null,
    val count: Int = 1,
)

data class SentryTarget(val endpoint: String, val key: String, val dsn: String)

object TelemetryScrubber {
    val PRODUCT_EVENTS: Set<String> = setOf(
        "page_viewed",
        "entry_created",
        "todo_completed",
        "space_created",
        "space_encrypted",
        "sticker_sent",
        "call_started",
        "search_used",
        "backup_exported",
        "report_submitted",
        "telegram_linked",
        "notion_connected",
        "google_photos_connected",
        "ai_app_connected",
    )

    private val STATIC_ROUTES = setOf(
        "/journal", "/calendar", "/timeline", "/photos", "/map", "/links", "/files",
        "/archive", "/trash", "/history", "/tags", "/vaults", "/folders", "/search",
        "/settings", "/feedback", "/admin", "/oauth/authorize", "/pair", "/today", "/upcoming",
    )

    private val QUOTED_RE = Regex("""["'“”`][^\n]*?["'“”`]""")
    private val URL_RE = Regex("""https?://\S+""", RegexOption.IGNORE_CASE)
    private val QUERY_RE = Regex("""\?\S+""")
    private val EMAIL_RE = Regex("""[^\s@]+@[^\s@]+\.[^\s@]+""")
    private val UUID_RE = Regex("""[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}""", RegexOption.IGNORE_CASE)
    private val LONG_TOKEN_RE = Regex("""[A-Za-z0-9_-]{24,}""")
    private val NON_PRINTABLE_RE = Regex("""[^\x20-\x7E]""")
    private val SAFE_NAME_RE = Regex("""[^A-Za-z0-9_.-]""")

    fun normalizeRoute(raw: String?): String {
        if (raw.isNullOrBlank()) return "/other"
        val path = raw.substringBefore('?').substringBefore('#').trimEnd('/').ifEmpty { "/" }
        if (path == "/") return "/journal"
        if (path in STATIC_ROUTES) return path
        return when {
            path.startsWith("/journal/") -> "/journal/:id"
            path.startsWith("/vault/") -> "/vault/:id"
            path.startsWith("/vaults/") -> "/vaults"
            path.startsWith("/folders/") -> "/folders/:id"
            path.startsWith("/feedback/") -> "/feedback/:id"
            path.startsWith("/settings/") -> "/settings/:group"
            path.startsWith("/card/") -> if (path.endsWith("/history")) "/card/:id/history" else "/card/:id"
            path.startsWith("/day/") -> "/day/:date"
            path.startsWith("/s/") -> "/s/:token"
            path.startsWith("/call/") -> "/call/:token"
            path.startsWith("/join/") -> "/join/:token"
            else -> "/other"
        }
    }

    fun scrubErrorName(raw: String?): String {
        if (raw.isNullOrBlank()) return "Error"
        return raw.trim().replace(SAFE_NAME_RE, "").take(64).ifEmpty { "Error" }
    }

    fun scrubMessage(raw: String?): String {
        if (raw.isNullOrBlank()) return "Unknown error"
        val firstLine = raw.substringBefore('\n')
        return firstLine
            .replace(QUOTED_RE, "\"…\"")
            .replace(URL_RE, "https://…")
            .replace(QUERY_RE, "?…")
            .replace(EMAIL_RE, "…@…")
            .replace(UUID_RE, ":id")
            .replace(LONG_TOKEN_RE, ":token")
            .replace(Regex("""[\r\n\t]+"""), " ")
            .replace(NON_PRINTABLE_RE, "")
            .trim()
            .take(120)
            .ifEmpty { "Unknown error" }
    }

    fun parseSentryDsn(dsn: String?): SentryTarget? {
        if (dsn.isNullOrBlank()) return null
        return runCatching {
            val uri = URI(dsn.trim())
            if (!uri.scheme.equals("https", ignoreCase = true)) return null
            val key = uri.userInfo?.substringBefore(':')?.takeIf { it.isNotBlank() } ?: return null
            val host = uri.host?.takeIf { it.isNotBlank() } ?: return null
            val portPart = if (uri.port > 0) ":${uri.port}" else ""
        val segments = uri.path.orEmpty().trim('/').split('/').filter { it.isNotEmpty() }
            val projectId = segments.lastOrNull() ?: return null
            if (!projectId.all { it.isDigit() }) return null
            val prefix = if (segments.size > 1) "/" + segments.dropLast(1).joinToString("/") else ""
            SentryTarget(
                endpoint = "https://$host$portPart$prefix/api/$projectId/envelope/",
                key = key,
                dsn = dsn.trim(),
            )
        }.getOrNull()
    }

    fun routeFromTrailLabel(label: String?): String {
        val lower = label?.trim()?.lowercase().orEmpty()
        if (lower.isEmpty()) return "/other"
        if (lower.startsWith("/")) return normalizeRoute(lower)
        return when {
            "settings" in lower -> "/settings"
            "calendar" in lower -> "/calendar"
            "timeline" in lower -> "/timeline"
            "photo" in lower -> "/photos"
            "map" in lower -> "/map"
            "link" in lower -> "/links"
            "file" in lower -> "/files"
            "tag" in lower -> "/tags"
            "search" in lower -> "/search"
            "trash" in lower -> "/trash"
            "history" in lower -> "/history"
            "archive" in lower -> "/archive"
            "spaces" in lower || "vaults" in lower -> "/vaults"
            "space" in lower || "vault" in lower -> "/vault/:id"
            "journal" in lower -> "/journal"
            else -> "/other"
        }
    }

    fun scrubStack(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        return raw.lineSequence().take(12).map { scrubMessage(it) }.joinToString("\n").take(1200)
    }

    /** Splits a formatted `ErrorClass: message\n  at ...` crash blob into `(errorName, scrubbedMessage)`. */
    fun splitCrashHeader(rawError: String): Pair<String, String> {
        val firstLine = rawError.substringBefore('\n').trim()
        val idx = firstLine.indexOf(':')
        return if (idx > 0) {
            val name = scrubErrorName(firstLine.substring(0, idx).substringAfterLast('.'))
            val msg = scrubMessage(firstLine.substring(idx + 1))
            name to msg
        } else {
            "Crash" to scrubMessage(firstLine)
        }
    }
}

/** Lightweight, zero-SDK telemetry client for Android (`platform = "android"`). */
class TelemetryClient(
    private val appVersion: String,
    private val enabled: () -> Boolean,
    private val sendEvents: suspend (platform: String, events: List<TelemetryEvent>) -> Unit,
    private val sendError: suspend (platform: String, appVersion: String, route: String, errorName: String, message: String) -> Unit,
    private val httpPost: suspend (url: String, contentType: String, body: String) -> Unit = ::defaultTelemetryPost,
    private val platform: String = "android",
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val lock = Any()
    private val pending = LinkedHashMap<String, TelemetryEvent>()
    private val recentErrors = LinkedHashMap<String, Long>()
    private val errorWindow = ArrayDeque<Long>()
    private val distinctId = UUID.randomUUID().toString()
    @Volatile private var config = TelemetryConfig()

    fun configure(next: TelemetryConfig) {
        val host = next.posthogHost.trim().trimEnd('/').takeIf { it.startsWith("https://", ignoreCase = true) }
            ?: "https://us.i.posthog.com"
        config = TelemetryConfig(
            posthogKey = next.posthogKey?.trim()?.takeIf { it.isNotEmpty() },
            posthogHost = host,
            sentryDsn = next.sentryDsn?.trim()?.takeIf { it.isNotEmpty() },
        )
    }

    fun track(event: String, route: String? = null) {
        if (!enabled() || event !in TelemetryScrubber.PRODUCT_EVENTS) return
        val normalizedRoute = if (event == "page_viewed") TelemetryScrubber.normalizeRoute(route) else null
        val key = "$event\u0000${normalizedRoute.orEmpty()}"
        synchronized(lock) {
            val cur = pending[key]
            pending[key] = if (cur != null) cur.copy(count = (cur.count + 1).coerceAtMost(50))
            else TelemetryEvent(event = event, route = normalizedRoute, count = 1)
        }
    }

    fun clearPending() {
        synchronized(lock) { pending.clear() }
    }

    fun pendingCount(): Int = synchronized(lock) { pending.size }

    suspend fun flush() {
        val batch = synchronized(lock) {
            if (pending.isEmpty()) return
            if (!enabled()) {
                pending.clear()
                return
            }
            pending.values.toList().also { pending.clear() }
        }
        runCatching { sendEvents(platform, batch) }

        val key = config.posthogKey ?: return
        val nowIso = Instant.ofEpochMilli(clock()).toString()
        val items = batch.map { item ->
            jobj(
                "event" to j(item.event),
                "properties" to jobj(
                    "distinct_id" to j(distinctId),
                    "\$process_person_profile" to j(false),
                    "platform" to j(platform),
                    "app_version" to j(appVersion),
                    "route" to item.route?.let { j(it) },
                    "count" to if (item.count > 1) j(item.count) else null,
                ),
                "timestamp" to j(nowIso),
            )
        }
        val payload = jobj("api_key" to j(key), "batch" to JsonArray(items)).toString()
        runCatching { httpPost("${config.posthogHost}/batch/", "application/json", payload) }
    }

    suspend fun reportError(
        errorName: String,
        rawMessage: String,
        route: String = "/other",
        versionOverride: String? = null,
        scrubbedStack: String = "",
    ) {
        if (!enabled()) return
        val now = clock()
        val safeRoute = TelemetryScrubber.normalizeRoute(route)
        val safeName = TelemetryScrubber.scrubErrorName(errorName)
        val safeMsg = TelemetryScrubber.scrubMessage(rawMessage)
        val ver = (versionOverride?.takeIf { it.isNotBlank() } ?: appVersion).take(32)
        val dedupKey = "$safeRoute\u0000$safeName\u0000$safeMsg"

        val allowed = synchronized(lock) {
            while (errorWindow.isNotEmpty() && now - errorWindow.first() > 60_000L) errorWindow.removeFirst()
            if (errorWindow.size >= 8) {
                false
            } else {
                val prev = recentErrors[dedupKey]
                if (prev != null && now - prev < 60_000L) {
                    false
                } else {
                    recentErrors[dedupKey] = now
                    errorWindow.addLast(now)
                    if (recentErrors.size > 64) {
                        val iter = recentErrors.entries.iterator()
                        while (iter.hasNext()) {
                            if (now - iter.next().value >= 60_000L) iter.remove()
                        }
                    }
                    true
                }
            }
        }
        if (!allowed) return

        runCatching { sendError(platform, ver, safeRoute, safeName, safeMsg) }

        val sentry = TelemetryScrubber.parseSentryDsn(config.sentryDsn) ?: return
        val eventId = UUID.randomUUID().toString().replace("-", "").take(32)
        val envHeader = jobj(
            "event_id" to j(eventId),
            "sent_at" to j(Instant.ofEpochMilli(now).toString()),
            "dsn" to j(sentry.dsn),
        ).toString()
        val itemHeader = jobj("type" to j("event")).toString()
        val body = jobj(
            "event_id" to j(eventId),
            "timestamp" to j(now / 1000L),
            "level" to j("error"),
            "platform" to j("java"),
            "release" to j(ver),
            "tags" to jobj("app_platform" to j(platform), "route" to j(safeRoute)),
            "exception" to jobj("values" to JsonArray(listOf(jobj("type" to j(safeName), "value" to j(safeMsg))))),
            "extra" to if (scrubbedStack.isNotBlank()) jobj("scrubbed_stack" to j(scrubbedStack.take(1200))) else null,
        ).toString()
        val envelope = "$envHeader\n$itemHeader\n$body\n"
        val encodedKey = URLEncoder.encode(sentry.key, "UTF-8")
        runCatching {
            httpPost("${sentry.endpoint}?sentry_key=$encodedKey&sentry_version=7", "application/x-sentry-envelope", envelope)
        }
    }

    suspend fun reportSavedCrash(rawError: String, crashVersion: String, lastRoute: String = "/other") {
        val (name, msg) = TelemetryScrubber.splitCrashHeader(rawError)
        reportError(
            errorName = name,
            rawMessage = msg,
            route = lastRoute,
            versionOverride = crashVersion,
            scrubbedStack = TelemetryScrubber.scrubStack(rawError),
        )
    }
}

private suspend fun defaultTelemetryPost(url: String, contentType: String, body: String) = withContext(Dispatchers.IO) {
    val conn = (URL(url).openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        connectTimeout = 5_000
        readTimeout = 5_000
        doOutput = true
        setRequestProperty("Content-Type", contentType)
    }
    try {
        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        conn.responseCode
    } finally {
        conn.disconnect()
    }
}
