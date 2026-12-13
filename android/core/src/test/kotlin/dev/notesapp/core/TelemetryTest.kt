package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TelemetryTest {
    @Test
    fun normalizesRoutesScrubsErrorsAndParsesSentryDsn() {
        assertEquals("/vault/:id", TelemetryScrubber.normalizeRoute("/vault/550e8400-e29b-41d4-a716-446655440000?q=secret"))
        assertEquals("/card/:id", TelemetryScrubber.normalizeRoute("/card/abc-123"))
        assertEquals("/journal", TelemetryScrubber.normalizeRoute("/"))
        assertEquals("/settings/:group", TelemetryScrubber.normalizeRoute("/settings/privacy"))

        val scrubbed = TelemetryScrubber.scrubMessage(
            """NullPointerException on "Private Diary" for alice@secret.com at https://notes.app/x?k=1 (550e8400-e29b-41d4-a716-446655440000)""",
        )
        assertFalse(scrubbed.contains("Private Diary"))
        assertFalse(scrubbed.contains("alice@secret.com"))
        assertFalse(scrubbed.contains("k=1"))
        assertFalse(scrubbed.contains("550e8400"))

        val dsn = TelemetryScrubber.parseSentryDsn("https://pub123@o456.ingest.us.sentry.io/789")
        assertNotNull(dsn)
        assertEquals("https://o456.ingest.us.sentry.io/api/789/envelope/", dsn.endpoint)
        assertEquals("pub123", dsn.key)
        val prefixedDsn = TelemetryScrubber.parseSentryDsn("https://pub123@sentry.example.com/sub/42")
        assertNotNull(prefixedDsn)
        assertEquals("https://sentry.example.com/sub/api/42/envelope/", prefixedDsn.endpoint)
        assertNull(TelemetryScrubber.parseSentryDsn("http://insecure@example.com/123"))
        assertNull(TelemetryScrubber.parseSentryDsn("not-a-dsn"))

        assertEquals("/settings", TelemetryScrubber.routeFromTrailLabel("Settings"))
        assertEquals("/vault/:id", TelemetryScrubber.routeFromTrailLabel("space abc12345…"))
        assertEquals("/vaults", TelemetryScrubber.routeFromTrailLabel("Spaces"))
        assertEquals("/journal", TelemetryScrubber.routeFromTrailLabel("Journal"))
        assertEquals("/photos", TelemetryScrubber.routeFromTrailLabel("/photos"))
        assertEquals("/other", TelemetryScrubber.routeFromTrailLabel(null))
    }

    @Test
    fun batchesEventsAndForwardsToFirstPartyAndPostHogWhileRespectingOptOut() = runBlocking {
        var enabled = true
        val firstParty = mutableListOf<Pair<String, List<TelemetryEvent>>>()
        val externalPosts = mutableListOf<Triple<String, String, String>>()
        val client = TelemetryClient(
            appVersion = "2026.12.13",
            enabled = { enabled },
            sendEvents = { p, evs -> firstParty.add(p to evs) },
            sendError = { _, _, _, _, _ -> },
            httpPost = { url, ct, body -> externalPosts.add(Triple(url, ct, body)) },
            clock = { 1_797_180_000_000L },
        )
        client.configure(TelemetryConfig(posthogKey = "phc_android_test", posthogHost = "https://eu.i.posthog.com"))

        client.track("page_viewed", "/vault/secret-vault-id")
        client.track("page_viewed", "/vault/another-id")
        client.track("entry_created")
        client.track("disallowed_custom_event")
        client.flush()

        assertEquals(1, firstParty.size)
        assertEquals("android", firstParty[0].first)
        assertEquals(
            listOf(
                TelemetryEvent("page_viewed", "/vault/:id", 2),
                TelemetryEvent("entry_created", null, 1),
            ),
            firstParty[0].second,
        )
        assertEquals(1, externalPosts.size)
        assertEquals("https://eu.i.posthog.com/batch/", externalPosts[0].first)
        assertTrue(externalPosts[0].third.contains("\"\$process_person_profile\":false"))
        assertFalse(externalPosts[0].third.contains("secret-vault-id"))

        // Opting out suppresses all events and crash reports.
        firstParty.clear()
        externalPosts.clear()
        enabled = false
        client.track("entry_created")
        client.flush()
        client.reportError("IllegalStateException", "boom", "/journal")
        assertTrue(firstParty.isEmpty())
        assertTrue(externalPosts.isEmpty())
    }

    @Test
    fun deduplicatesCrashesAndForwardsScrubbedSentryEnvelopes() = runBlocking {
        val firstPartyErrors = mutableListOf<List<String>>()
        val externalPosts = mutableListOf<Triple<String, String, String>>()
        val client = TelemetryClient(
            appVersion = "2026.12.13",
            enabled = { true },
            sendEvents = { _, _ -> },
            sendError = { p, v, r, n, m -> firstPartyErrors.add(listOf(p, v, r, n, m)) },
            httpPost = { url, ct, body -> externalPosts.add(Triple(url, ct, body)) },
            clock = { 1_797_180_000_000L },
        )
        client.configure(TelemetryConfig(sentryDsn = "https://key123@o1.ingest.sentry.io/42"))

        client.reportSavedCrash(
            rawError = "java.lang.IllegalStateException: Failed on \"Top Secret\" for bob@test.com\n  at dev.notesapp.app.Main.run(Main.kt:10)",
            crashVersion = "2026.12.12",
            lastRoute = "/card/secret-id",
        )
        // Same crash within 60s should be deduplicated.
        client.reportSavedCrash(
            rawError = "java.lang.IllegalStateException: Failed on \"Other Secret\" for bob@test.com",
            crashVersion = "2026.12.12",
            lastRoute = "/card/other-id",
        )

        assertEquals(1, firstPartyErrors.size)
        assertEquals(listOf("android", "2026.12.12", "/card/:id", "IllegalStateException"), firstPartyErrors[0].take(4))
        assertFalse(firstPartyErrors[0][4].contains("Top Secret"))
        assertFalse(firstPartyErrors[0][4].contains("bob@test.com"))

        assertEquals(1, externalPosts.size)
        assertTrue(externalPosts[0].first.startsWith("https://o1.ingest.sentry.io/api/42/envelope/"))
        assertEquals("application/x-sentry-envelope", externalPosts[0].second)
        assertTrue(externalPosts[0].third.contains("\"release\":\"2026.12.12\""))
        assertFalse(externalPosts[0].third.contains("Top Secret"))
    }
}
