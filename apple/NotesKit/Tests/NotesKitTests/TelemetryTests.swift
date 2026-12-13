import Foundation
import Testing

@testable import NotesKit

@Suite struct TelemetryTests {
    private actor Recorder {
        var enabled = true
        var now = Date(timeIntervalSince1970: 1_700_000_000)
        var eventBatches: [(platform: String, events: [TelemetryEvent])] = []
        var errors: [(platform: String, appVersion: String, route: String, errorName: String, message: String)] = []
        var externalCalls: [(url: URL, contentType: String, body: Data)] = []

        func setEnabled(_ value: Bool) { enabled = value }
        func advance(_ seconds: TimeInterval) { now = now.addingTimeInterval(seconds) }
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

    @Test func normalizesRoutesWithoutIdsOrQueries() {
        #expect(TelemetryScrubber.normalizeRoute("") == "/")
        #expect(TelemetryScrubber.normalizeRoute("/space/vault-abc123?q=secret#top") == "/space/:id")
        #expect(TelemetryScrubber.normalizeRoute("/card/0f8fad5b-d9cb-469f-a165-70867728950e") == "/card/:id")
        #expect(TelemetryScrubber.normalizeRoute("/invite/supersecrettoken123456") == "/invite/:token")
        #expect(TelemetryScrubber.normalizeRoute("/items/12345/details") == "/items/:id/details")
        #expect(TelemetryScrubber.normalizeRoute("calendar") == "/calendar")
    }

    @Test func scrubsPiiQuotedTextUrlsAndTokens() {
        let raw = #"Failed to save "My private diary note" for ann@example.com at https://notes.test/x?k=secret (0f8fad5b-d9cb-469f-a165-70867728950e) token_abcdefghijklmnopqrstuvwxyz1234"#
        let scrubbed = TelemetryScrubber.scrubMessage(raw)
        #expect(!scrubbed.contains("private diary"))
        #expect(!scrubbed.contains("ann@example.com"))
        #expect(!scrubbed.contains("https://notes.test"))
        #expect(!scrubbed.contains("0f8fad5b-d9cb"))
        #expect(!scrubbed.contains("abcdefghijklmnopqrstuvwxyz"))
        #expect(scrubbed.contains("[redacted]"))
        #expect(scrubbed.contains("[email]"))
        #expect(scrubbed.contains("[url]"))
        #expect(scrubbed.contains("[id]"))
        #expect(scrubbed.contains("[token]"))
    }

    @Test func parsesSentryDsn() {
        let target = TelemetryScrubber.parseSentryDsn("https://abc123public@o456.ingest.us.sentry.io/789012")
        #expect(target?.publicKey == "abc123public")
        #expect(target?.endpoint.absoluteString == "https://o456.ingest.us.sentry.io/api/789012/envelope/")

        let prefixed = TelemetryScrubber.parseSentryDsn("https://key@sentry.example.com/sub/42")
        #expect(prefixed?.endpoint.absoluteString == "https://sentry.example.com/sub/api/42/envelope/")

        #expect(TelemetryScrubber.parseSentryDsn("not-a-dsn") == nil)
        #expect(TelemetryScrubber.parseSentryDsn("https://missingkey.sentry.io/123") == nil)
        #expect(TelemetryScrubber.parseSentryDsn("https://key@sentry.io/notnumeric") == nil)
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

        await client.configure(TelemetryConfig(posthogKey: "phc_test_key", posthogHost: "https://us.i.posthog.com", sentryDsn: nil))
        await client.track("page_viewed", route: "/space/vault-1234567890123456")
        await client.track("page_viewed", route: "/space/vault-9999999999999999")
        await client.track("not_in_allowlist", route: "/secret")
        #expect(await client.pendingCount() == 1)

        await client.flush()
        #expect(await client.pendingCount() == 0)

        let batches = await recorder.eventBatches
        #expect(batches.count == 1)
        #expect(batches[0].platform == "macos")
        #expect(batches[0].events == [TelemetryEvent(event: "page_viewed", route: "/space/:id", count: 2)])

        let ext = await recorder.externalCalls
        #expect(ext.count == 1)
        #expect(ext[0].url.absoluteString == "https://us.i.posthog.com/batch/")
        let bodyStr = String(decoding: ext[0].body, as: UTF8.self)
        #expect(bodyStr.contains("\"$process_person_profile\":false"))
        #expect(bodyStr.contains("\"platform\":\"macos\""))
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
        await client.reportSavedCrash(rawError: crash, crashVersion: "1.2.2", lastRoute: "/space/vault-123")
        await client.reportSavedCrash(rawError: crash, crashVersion: "1.2.2", lastRoute: "/space/vault-123")

        let errs = await recorder.errors
        #expect(errs.count == 1)
        #expect(errs[0].platform == "ios")
        #expect(errs[0].appVersion == "1.2.2")
        #expect(errs[0].route == "/space/:id")
        #expect(errs[0].errorName == "SIGABRT")
        #expect(!errs[0].message.contains("Private Note"))
        #expect(!errs[0].message.contains("user@example.com"))

        let ext = await recorder.externalCalls
        #expect(ext.count == 1)
        #expect(ext[0].contentType == "application/x-sentry-envelope")
        let envBody = String(decoding: ext[0].body, as: UTF8.self)
        #expect(envBody.contains("\"platform\":\"cocoa\""))
        #expect(envBody.contains("\"release\":\"notes-app@1.2.2\""))
        #expect(!envBody.contains("Private Note"))

        // Turning off telemetry suppresses further tracking and crash reports.
        enabled.set(false)
        await client.track("entry_created", route: "/")
        await client.flush()
        clock.set(Date(timeIntervalSince1970: 1_700_000_200))
        await client.reportError(errorName: "TestError", rawMessage: "after opt out", route: "/")
        #expect(await recorder.eventBatches.isEmpty)
        #expect(await recorder.errors.count == 1)
    }
}
