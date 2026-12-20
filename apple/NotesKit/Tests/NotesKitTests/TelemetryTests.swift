import Foundation
import Testing

@testable import NotesKit

@Suite struct TelemetryTests {
    private actor Recorder {
        var eventBatches: [(platform: String, events: [TelemetryEvent])] = []
        var errors: [(platform: String, appVersion: String, route: String, errorName: String, message: String)] = []
        var externalCalls: [(url: URL, contentType: String, body: Data)] = []

        func recordEvents(_ platform: String, _ events: [TelemetryEvent]) { eventBatches.append((platform, events)) }
        func recordError(_ platform: String, _ version: String, _ route: String, _ name: String, _ msg: String) {
            errors.append((platform, version, route, name, msg))
        }
        func recordExternal(_ url: URL, _ contentType: String, _ body: Data) {
            externalCalls.append((url, contentType, body))
        }
    }

    private final class AtomicBox<T: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var value: T
        init(_ initial: T) { value = initial }
        func get() -> T { lock.lock(); defer { lock.unlock() }; return value }
        func set(_ next: T) { lock.lock(); defer { lock.unlock() }; value = next }
    }

    @Test func normalizesCanonicalRoutesAndTrailLabels() {
        #expect(TelemetryScrubber.normalizeRoute("") == "/other")
        #expect(TelemetryScrubber.normalizeRoute("/") == "/journal")
        #expect(TelemetryScrubber.normalizeRoute("/vault/vault-abc123?q=secret#top") == "/vault/:id")
        #expect(TelemetryScrubber.normalizeRoute("/card/0f8fad5b-d9cb-469f-a165-70867728950e") == "/card/:id")
        #expect(TelemetryScrubber.normalizeRoute("/card/abc/history") == "/card/:id/history")
        #expect(TelemetryScrubber.normalizeRoute("/settings/privacy") == "/settings/privacy")
        #expect(TelemetryScrubber.normalizeRoute("/settings/unknown-tab") == "/settings/:group")
        #expect(TelemetryScrubber.normalizeRoute("/join/supersecrettoken123456") == "/join/:token")
        #expect(TelemetryScrubber.normalizeRoute("/calendar") == "/calendar")
        #expect(TelemetryScrubber.normalizeRoute("/unknown/foo") == "/other")

        #expect(TelemetryScrubber.routeFromTrailLabel("Settings") == "/settings")
        #expect(TelemetryScrubber.routeFromTrailLabel("space abc12345…") == "/vault/:id")
        #expect(TelemetryScrubber.routeFromTrailLabel("Spaces") == "/vaults")
        #expect(TelemetryScrubber.routeFromTrailLabel("Journal") == "/journal")
        #expect(TelemetryScrubber.routeFromTrailLabel("/photos") == "/photos")
        #expect(TelemetryScrubber.routeFromTrailLabel(nil) == "/other")
    }

    @Test func scrubsPiiQuotedTextUrlsAndTokens() {
        let raw = #"Failed to save "My private diary note" for ann@example.com at https://notes.test/x?k=secret (0f8fad5b-d9cb-469f-a165-70867728950e) token_abcdefghijklmnopqrstuvwxyz1234"#
        let scrubbed = TelemetryScrubber.scrubMessage(raw)
        #expect(!scrubbed.contains("private diary"))
        #expect(!scrubbed.contains("ann@example.com"))
        #expect(!scrubbed.contains("https://notes.test"))
        #expect(!scrubbed.contains("0f8fad5b-d9cb"))
        #expect(!scrubbed.contains("abcdefghijklmnopqrstuvwxyz"))
        #expect(scrubbed.contains("…"))
        #expect(scrubbed.contains(":id"))
        #expect(scrubbed.contains(":token"))
    }

    @Test func parsesHttpsSentryDsnAndNormalizesPostHogHost() {
        let target = TelemetryScrubber.parseSentryDsn("https://abc123public@o456.ingest.us.sentry.io/789012")
        #expect(target?.publicKey == "abc123public")
        #expect(target?.endpoint.absoluteString == "https://o456.ingest.us.sentry.io/api/789012/envelope/")

        let prefixed = TelemetryScrubber.parseSentryDsn("https://key@sentry.example.com/sub/42")
        #expect(prefixed?.endpoint.absoluteString == "https://sentry.example.com/sub/api/42/envelope/")

        #expect(TelemetryScrubber.parseSentryDsn("http://key@insecure.sentry.io/123") == nil)
        #expect(TelemetryScrubber.parseSentryDsn("not-a-dsn") == nil)
        #expect(TelemetryScrubber.parseSentryDsn("https://missingkey.sentry.io/123") == nil)
        #expect(TelemetryScrubber.parseSentryDsn("https://key@sentry.io/notnumeric") == nil)

        #expect(TelemetryScrubber.normalizePostHogHost("https://eu.i.posthog.com/") == "https://eu.i.posthog.com")
        #expect(TelemetryScrubber.normalizePostHogHost("http://insecure.example.com") == "https://us.i.posthog.com")
        #expect(TelemetryScrubber.normalizePostHogHost(nil) == "https://us.i.posthog.com")
    }

    @Test func splitsCrashHeaderAndScrubsStack() {
        let raw = """
        NSInvalidArgumentException: Failed reading "Top Secret Note" for bob@example.com
        0   Notes  0x100123  foo + 42
        1   Notes  0x100456  https://secret.example.com/path?token=xyz
        """
        let (name, msg) = TelemetryScrubber.splitCrashHeader(raw)
        #expect(name == "NSInvalidArgumentException")
        #expect(!msg.contains("Top Secret"))
        #expect(!msg.contains("bob@example.com"))

        let stack = TelemetryScrubber.scrubStack(raw)
        #expect(!stack.contains("Top Secret"))
        #expect(!stack.contains("secret.example.com"))
    }

    @Test func batchesAllowlistedEventsAndForwardsCookielessPostHog() async throws {
        let recorder = Recorder()
        let enabled = AtomicBox(true)
        let clock = AtomicBox(Date(timeIntervalSince1970: 1_700_000_000))

        let client = TelemetryClient(
            platform: "macos",
            appVersion: "1.2.3",
            isEnabled: { enabled.get() },
            sendEvents: { p, evs in await recorder.recordEvents(p, evs) },
            sendError: { p, v, r, n, m in await recorder.recordError(p, v, r, n, m) },
            postExternal: { u, ct, b in await recorder.recordExternal(u, ct, b) },
            now: { clock.get() }
        )

        await client.configure(TelemetryConfig(posthogKey: "phc_test_key", posthogHost: "http://insecure.example.com", sentryDsn: nil))
        await client.track("page_viewed", route: "/vault/vault-1234567890123456")
        await client.track("page_viewed", route: "/vault/vault-9999999999999999")
        await client.track("entry_created", route: "/vault/vault-1234567890123456")
        await client.track("not_in_allowlist", route: "/secret")
        #expect(await client.pendingCount() == 2)

        await client.flush()
        #expect(await client.pendingCount() == 0)

        let batches = await recorder.eventBatches
        #expect(batches.count == 1)
        #expect(batches[0].platform == "macos")
        let sorted = batches[0].events.sorted { $0.event < $1.event }
        #expect(sorted == [
            TelemetryEvent(event: "entry_created", route: nil, count: 1),
            TelemetryEvent(event: "page_viewed", route: "/vault/:id", count: 2),
        ])

        let ext = await recorder.externalCalls
        #expect(ext.count == 1)
        // Non-HTTPS PostHog host safely falls back to the US HTTPS ingest endpoint.
        #expect(ext[0].url.absoluteString == "https://us.i.posthog.com/batch/")
        let bodyStr = String(decoding: ext[0].body, as: UTF8.self)
        #expect(bodyStr.contains("\"$process_person_profile\":false"))
        #expect(bodyStr.contains("\"platform\":\"macos\""))
        #expect(bodyStr.contains("\"route\":\"\\/vault\\/:id\"") || bodyStr.contains("\"route\":\"/vault/:id\""))
        #expect(!bodyStr.contains("vault-1234567890123456"))
    }

    @Test func respectsOptOutAndDeduplicatesErrorsWithSentryForwarding() async {
        let recorder = Recorder()
        let enabled = AtomicBox(true)
        let clock = AtomicBox(Date(timeIntervalSince1970: 1_700_000_000))

        let client = TelemetryClient(
            platform: "ios",
            appVersion: "1.2.3",
            isEnabled: { enabled.get() },
            sendEvents: { p, evs in await recorder.recordEvents(p, evs) },
            sendError: { p, v, r, n, m in await recorder.recordError(p, v, r, n, m) },
            postExternal: { u, ct, b in await recorder.recordExternal(u, ct, b) },
            now: { clock.get() }
        )

        await client.configure(TelemetryConfig(sentryDsn: "https://pub123@o1.ingest.sentry.io/999"))

        // Duplicate within 60s is only sent once.
        let crash = "SIGABRT: Failed on \"Private Note\" for user@example.com\n0 Notes 0x1"
        await client.reportSavedCrash(rawError: crash, crashVersion: "1.2.2", lastRoute: "/vault/vault-123")
        await client.reportSavedCrash(rawError: crash, crashVersion: "1.2.2", lastRoute: "/vault/vault-123")

        let errs = await recorder.errors
        #expect(errs.count == 1)
        #expect(errs[0].platform == "ios")
        #expect(errs[0].appVersion == "1.2.2")
        #expect(errs[0].route == "/vault/:id")
        #expect(errs[0].errorName == "SIGABRT")
        #expect(!errs[0].message.contains("Private Note"))
        #expect(!errs[0].message.contains("user@example.com"))

        let ext = await recorder.externalCalls
        #expect(ext.count == 1)
        #expect(ext[0].contentType == "application/x-sentry-envelope")
        let envBody = String(decoding: ext[0].body, as: UTF8.self)
        #expect(envBody.contains("\"platform\":\"cocoa\""))
        #expect(envBody.contains("\"release\":\"1.2.2\""))
        #expect(envBody.contains("\"app_platform\":\"ios\""))
        #expect(envBody.contains("\"scrubbed_stack\""))
        #expect(envBody.hasSuffix("\n"))
        #expect(!envBody.contains("Private Note"))

        // Turning off telemetry suppresses further tracking and crash reports.
        enabled.set(false)
        await client.track("entry_created", route: "/journal")
        await client.flush()
        clock.set(Date(timeIntervalSince1970: 1_700_000_200))
        await client.reportError(errorName: "TestError", rawMessage: "after opt out", route: "/journal")
        #expect(await recorder.eventBatches.isEmpty)
        #expect(await recorder.errors.count == 1)
    }

    @Test func hardensScrubbingHiddenRoutesCrashHeadersHostValidationAndSentryStack() async {
        // Hidden vault and invite/public routes collapse cleanly.
        #expect(TelemetryScrubber.normalizeRoute("/vaults/hidden") == "/vaults")
        #expect(TelemetryScrubber.normalizeRoute("/join-folder/secret123") == "/join-folder/:token")
        #expect(TelemetryScrubber.normalizeRoute("/invite-links/secret123") == "/invite-links/:token")
        #expect(TelemetryScrubber.normalizeRoute("/folder-invites/secret123") == "/folder-invites/:token")
        #expect(TelemetryScrubber.normalizeRoute("/public/calls/secret123") == "/public/calls/:token")
        #expect(TelemetryScrubber.normalizeRoute("/public/calendar/secret123") == "/public/calendar/:token")

        // Apostrophe quote inversion, unclosed quotes, %40 email, Bearer/JWT/OAuth KV, non-HTTP URLs, /Users/, #fragment.
        let apostrophe = TelemetryScrubber.scrubMessage(#"Couldn't decrypt "Top Secret Diary" for alice%40secret.com (550e8400-e29b-41d4-a716-446655440000)"#)
        #expect(!apostrophe.contains("Top Secret"))
        #expect(!apostrophe.contains("alice"))
        #expect(apostrophe.contains("Couldn't"))
        #expect(apostrophe.contains("for …@…"))
        #expect(apostrophe.contains("(:id)"))

        let unclosed = TelemetryScrubber.scrubMessage(#"Error reading "Unclosed private note"#)
        #expect(!unclosed.contains("Unclosed private"))
        let unclosedSingle = TelemetryScrubber.scrubMessage("Error reading 'Unclosed single private")
        #expect(!unclosedSingle.contains("Unclosed single"))

        let secrets = TelemetryScrubber.scrubMessage(
            "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig access_token=ghp_secret wss://sync.test/a file:///Users/alice/secret.txt /s/tok123#frag"
        )
        #expect(!secrets.contains("eyJhbGci"))
        #expect(!secrets.contains("ghp_secret"))
        #expect(!secrets.contains("sync.test"))
        #expect(!secrets.contains("alice"))
        #expect(!secrets.contains("tok123"))
        #expect(!secrets.contains("frag"))

        // Prose before colon is NOT accepted as an error class name.
        let (proseName, proseMsg) = TelemetryScrubber.splitCrashHeader(#"Failed reading note for ann@example.com: "Secret""#)
        #expect(proseName == "NativeCrash")
        #expect(!proseMsg.contains("ann@example.com"))
        #expect(!proseMsg.contains("Secret"))

        // PostHog host rejects userinfo, query, fragment, and invalid hostnames.
        #expect(TelemetryScrubber.normalizePostHogHost("https://user:pass@evil.example.com") == "https://us.i.posthog.com")
        #expect(TelemetryScrubber.normalizePostHogHost("https://eu.i.posthog.com?x=1") == "https://us.i.posthog.com")
        #expect(TelemetryScrubber.normalizePostHogHost("https://eu.i.posthog.com#frag") == "https://us.i.posthog.com")

        // reportError always scrubs caller-provided stack before forwarding to Sentry.
        let recorder = Recorder()
        let client = TelemetryClient(
            platform: "ios",
            appVersion: "1.2.3",
            isEnabled: { true },
            sendEvents: { p, evs in await recorder.recordEvents(p, evs) },
            sendError: { p, v, r, n, m in await recorder.recordError(p, v, r, n, m) },
            postExternal: { u, ct, b in await recorder.recordExternal(u, ct, b) },
            now: { Date(timeIntervalSince1970: 1_700_000_000) }
        )
        await client.configure(TelemetryConfig(sentryDsn: "https://pub123@o1.ingest.sentry.io/999"))
        await client.reportError(
            errorName: "SyncError",
            rawMessage: "boom",
            route: "/vaults/hidden",
            scrubbedStack: #"0 Notes frame "Secret Body" ann@example.com"#
        )
        let ext = await recorder.externalCalls
        #expect(ext.count == 1)
        let envBody = String(decoding: ext[0].body, as: UTF8.self)
        #expect(!envBody.contains("Secret Body"))
        #expect(!envBody.contains("ann@example.com"))
        #expect(!envBody.contains("/vaults/hidden"))
    }
}
