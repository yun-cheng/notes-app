import Foundation

/// Optional third-party telemetry configuration returned by `/api/config`.
public struct TelemetryConfig: Codable, Sendable, Equatable {
    public let posthogKey: String?
    public let posthogHost: String?
    public let sentryDsn: String?

    public init(posthogKey: String? = nil, posthogHost: String? = nil, sentryDsn: String? = nil) {
        self.posthogKey = posthogKey
        self.posthogHost = posthogHost
        self.sentryDsn = sentryDsn
    }
}

/// One aggregated, metadata-only product analytics event.
public struct TelemetryEvent: Codable, Sendable, Equatable {
    public let event: String
    public let route: String
    public let count: Int

    public init(event: String, route: String = "/", count: Int = 1) {
        self.event = event
        self.route = route
        self.count = count
    }
}

/// Parsed Sentry DSN target used to build Envelope API requests.
public struct SentryTarget: Sendable, Equatable {
    public let endpoint: URL
    public let publicKey: String
    public let dsn: String

    public init(endpoint: URL, publicKey: String, dsn: String) {
        self.endpoint = endpoint
        self.publicKey = publicKey
        self.dsn = dsn
    }
}

/// Privacy-first allowlists and scrubbers shared across Apple telemetry & crash reporting.
///
/// Never allows note text, titles, search terms, space names, emails, URLs, queries,
/// raw entity IDs, or long tokens to leave the device.
public enum TelemetryScrubber {
    /// Strict allowlist of product events accepted by `/api/telemetry/events`.
    public static let productEvents: Set<String> = [
        "page_viewed",
        "entry_created",
        "entry_updated",
        "search_used",
        "space_created",
        "space_shared",
        "attachment_uploaded",
        "call_started",
        "sticker_sent",
        "report_submitted",
        "sync_completed",
        "integration_connected",
        "backup_exported",
        "ai_client_connected",
    ]

    /// Normalizes a screen or path string into a coarse, ID-free route pattern.
    public static func normalizeRoute(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "/" }
        let noQuery = String(trimmed.prefix { $0 != "?" && $0 != "#" })
        let collapsed = noQuery.replacing(/\/+/, with: "/")
        let prefixed = collapsed.hasPrefix("/") ? collapsed : "/" + collapsed
        let segments = prefixed.split(separator: "/").map(String.init)
        guard !segments.isEmpty else { return "/" }

        var out: [String] = []
        var i = 0
        while i < segments.count {
            let seg = segments[i]
            let lower = seg.lowercased()
            if (lower == "space" || lower == "s" || lower == "card" || lower == "report") && i + 1 < segments.count {
                out.append(lower)
                out.append(":id")
                i += 2
                continue
            }
            if lower == "invite" && i + 1 < segments.count {
                out.append("invite")
                out.append(":token")
                i += 2
                continue
            }
            if isSensitiveSegment(seg) {
                out.append(":id")
            } else {
                let clean = seg.replacing(/[^A-Za-z0-9_.:-]/, with: "_")
                out.append(clean.isEmpty ? ":id" : String(clean.prefix(24)))
            }
            i += 1
        }
        return String(("/" + out.joined(separator: "/")).prefix(64))
    }

    private static func isSensitiveSegment(_ seg: String) -> Bool {
        if seg.wholeMatch(of: /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/) != nil {
            return true
        }
        if seg.wholeMatch(of: /^[0-9]+$/) != nil {
            return true
        }
        if seg.count >= 16 && seg.wholeMatch(of: /^[A-Za-z0-9_-]+$/) != nil {
            return true
        }
        return false
    }

    /// Cleans an error/exception class name into a safe short identifier.
    public static func scrubErrorName(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Error" }
        let cleaned = trimmed.replacing(/[^A-Za-z0-9_.:-]/, with: "_")
        let limited = String(cleaned.prefix(64))
        return limited.isEmpty ? "Error" : limited
    }

    /// Strips quoted text, URLs, query strings, emails, UUIDs, and long tokens from an error message.
    public static func scrubMessage(_ raw: String?) -> String {
        guard let raw else { return "" }
        let stripped = Calls.redactCallTokens(in: Aliases.redactInviteTokens(in: raw))
            .replacing(/"[^"\n]*"|'[^'\n]*'|“[^”\n]*”|`[^`\n]*`/, with: "\"[redacted]\"")
            .replacing(/https?:\/\/[^\s)]+/, with: "[url]")
            .replacing(/\?[^\s#]+/, with: "?[redacted]")
            .replacing(/[^\s@]+@[^\s@]+\.[^\s@]+/, with: "[email]")
            .replacing(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/, with: "[id]")
            .replacing(/[A-Za-z0-9_-]{24,}/, with: "[token]")
            .replacing(/\s+/, with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return String(stripped.prefix(240))
    }

    /// Scrubs each line of a stack trace or crash log so no PII or quoted text escapes.
    public static func scrubStack(_ raw: String, maxLength: Int = 1200) -> String {
        let lines = raw
            .split(whereSeparator: \.isNewline)
            .map { scrubMessage(String($0)) }
            .filter { !$0.isEmpty }
        return String(lines.joined(separator: "\n").prefix(maxLength))
    }

    /// Extracts `(errorName, message)` from the first line of a saved native crash report.
    public static func splitCrashHeader(_ rawError: String) -> (name: String, message: String) {
        guard let first = rawError
            .split(whereSeparator: \.isNewline)
            .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
            .first(where: { !$0.isEmpty })
        else {
            return ("NativeCrash", "Unhandled crash")
        }
        if let colon = first.firstIndex(of: ":") {
            let name = scrubErrorName(String(first[..<colon]))
            let rest = String(first[first.index(after: colon)...])
            let msg = scrubMessage(rest)
            return (name, msg.isEmpty ? name : msg)
        }
        let token = first.split(whereSeparator: \.isWhitespace).first.map(String.init)
        return (scrubErrorName(token), scrubMessage(first))
    }

    /// Parses a standard Sentry DSN (`https://<key>@<host>[/<prefix>]/<projectId>`).
    public static func parseSentryDsn(_ raw: String?) -> SentryTarget? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let publicKey = comps.user, !publicKey.isEmpty,
              let host = comps.host, !host.isEmpty
        else { return nil }

        let parts = comps.path.split(separator: "/").map(String.init)
        guard let projectId = parts.last,
              !projectId.isEmpty,
              projectId.allSatisfy(\.isNumber)
        else { return nil }

        let prefix = parts.count > 1 ? "/" + parts.dropLast().joined(separator: "/") : ""
        let portPart = comps.port.map { ":\($0)" } ?? ""
        guard let endpoint = URL(string: "\(scheme)://\(host)\(portPart)\(prefix)/api/\(projectId)/envelope/") else {
            return nil
        }
        return SentryTarget(endpoint: endpoint, publicKey: publicKey, dsn: trimmed)
    }
}

/// Privacy-first product analytics and crash reporter for macOS and iOS.
///
/// Mirrors the Web (`src/state/telemetry.ts`) and Android (`Telemetry.kt`) clients:
/// - First-party aggregated event counts (`POST /api/telemetry/events`)
/// - First-party scrubbed crash/error reports (`POST /api/telemetry/errors`)
/// - Optional cookieless PostHog forwarding (`$process_person_profile: false`)
/// - Optional errors-only Sentry Envelope API forwarding (no session replay, no PII)
public actor TelemetryClient {
    public static var currentPlatform: String {
        #if os(macOS)
        return "macos"
        #else
        return "ios"
        #endif
    }

    public static func defaultPostExternal(url: URL, contentType: String, body: Data) async throws {
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 10
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        req.httpBody = body
        _ = try await URLSession.shared.data(for: req)
    }

    public let platform: String
    public let appVersion: String

    private let isEnabled: @Sendable () -> Bool
    private let sendEvents: @Sendable (String, [TelemetryEvent]) async throws -> Void
    private let sendError: @Sendable (String, String, String, String, String) async throws -> Void
    private let postExternal: @Sendable (URL, String, Data) async throws -> Void
    private let now: @Sendable () -> Date

    private struct PendingEntry {
        let event: String
        let route: String
        var count: Int
    }

    private var config = TelemetryConfig()
    private var sentryTarget: SentryTarget?
    private var pending: [String: PendingEntry] = [:]
    private var recentErrors: [String: TimeInterval] = [:]
    private var errorWindowStart: TimeInterval = 0
    private var errorWindowCount = 0
    private let sessionId = UUID().uuidString.lowercased()

    private static let dedupWindowSeconds: TimeInterval = 60
    private static let maxErrorsPerMinute = 8
    private static let autoFlushBatchSize = 12

    public init(
        platform: String = TelemetryClient.currentPlatform,
        appVersion: String,
        isEnabled: @escaping @Sendable () -> Bool,
        sendEvents: @escaping @Sendable (String, [TelemetryEvent]) async throws -> Void,
        sendError: @escaping @Sendable (String, String, String, String, String) async throws -> Void,
        postExternal: @escaping @Sendable (URL, String, Data) async throws -> Void = TelemetryClient.defaultPostExternal,
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.platform = platform
        self.appVersion = appVersion.isEmpty ? "unknown" : String(appVersion.prefix(32))
        self.isEnabled = isEnabled
        self.sendEvents = sendEvents
        self.sendError = sendError
        self.postExternal = postExternal
        self.now = now
    }

    /// Applies optional PostHog / Sentry settings loaded from `/api/config`.
    public func configure(_ next: TelemetryConfig) {
        config = next
        sentryTarget = TelemetryScrubber.parseSentryDsn(next.sentryDsn)
    }

    /// Queues an allowlisted product event for batched delivery.
    public func track(_ event: String, route: String? = nil) async {
        guard isEnabled(), TelemetryScrubber.productEvents.contains(event) else { return }
        let normalized = TelemetryScrubber.normalizeRoute(route)
        let key = "\(event)|\(normalized)"
        if var existing = pending[key] {
            existing.count += 1
            pending[key] = existing
        } else {
            pending[key] = PendingEntry(event: event, route: normalized, count: 1)
        }
        if pending.count >= Self.autoFlushBatchSize {
            await flush()
        }
    }

    /// Drops queued events without sending (called when the user turns telemetry off).
    public func clearPending() {
        pending.removeAll()
    }

    /// Number of distinct queued event buckets waiting to flush.
    public func pendingCount() -> Int {
        pending.count
    }

    /// Flushes all queued product events to first-party D1 rollups and (if configured) PostHog.
    public func flush() async {
        guard !pending.isEmpty else { return }
        let drained = pending.values.map { TelemetryEvent(event: $0.event, route: $0.route, count: $0.count) }
        pending.removeAll()
        guard isEnabled() else { return }

        do {
            try await sendEvents(platform, drained)
        } catch {
            // Telemetry is best-effort and must never surface errors to the user.
        }

        await forwardToPostHog(drained)
    }

    /// Reports a scrubbed runtime error or crash to first-party rollups and (if configured) Sentry.
    public func reportError(
        errorName: String,
        rawMessage: String,
        route: String? = nil,
        versionOverride: String? = nil,
        scrubbedStack: String? = nil
    ) async {
        guard isEnabled() else { return }

        let normalizedRoute = TelemetryScrubber.normalizeRoute(route)
        let cleanName = TelemetryScrubber.scrubErrorName(errorName)
        let cleanMessage = TelemetryScrubber.scrubMessage(rawMessage)
        let cleanVersion: String = {
            let v = (versionOverride ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return v.isEmpty ? appVersion : String(v.prefix(32))
        }()

        let ts = now().timeIntervalSince1970
        if ts - errorWindowStart >= 60 {
            errorWindowStart = ts
            errorWindowCount = 0
        }
        guard errorWindowCount < Self.maxErrorsPerMinute else { return }

        let dedupKey = "\(normalizedRoute)|\(cleanName)|\(cleanMessage)"
        if let lastAt = recentErrors[dedupKey], ts - lastAt < Self.dedupWindowSeconds {
            return
        }
        recentErrors[dedupKey] = ts
        errorWindowCount += 1
        if recentErrors.count > 64 {
            recentErrors = recentErrors.filter { ts - $0.value < Self.dedupWindowSeconds }
        }

        do {
            try await sendError(platform, cleanVersion, normalizedRoute, cleanName, cleanMessage)
        } catch {
            // Best-effort.
        }

        await forwardToSentry(
            errorName: cleanName,
            message: cleanMessage,
            route: normalizedRoute,
            version: cleanVersion,
            scrubbedStack: scrubbedStack
        )
    }

    /// Reports a native crash saved by `Crashes.watch()` on the previous launch.
    public func reportSavedCrash(rawError: String, crashVersion: String? = nil, lastRoute: String? = nil) async {
        let (name, msg) = TelemetryScrubber.splitCrashHeader(rawError)
        let stack = TelemetryScrubber.scrubStack(rawError)
        await reportError(
            errorName: name,
            rawMessage: msg,
            route: lastRoute ?? "/",
            versionOverride: crashVersion,
            scrubbedStack: stack.isEmpty ? nil : stack
        )
    }

    // MARK: - Optional third-party forwarding

    private struct PostHogBatch: Encodable {
        let api_key: String
        let batch: [PostHogItem]
    }

    private struct PostHogItem: Encodable {
        let event: String
        let distinct_id: String
        let timestamp: String
        let properties: PostHogProps
    }

    private struct PostHogProps: Encodable {
        let processPersonProfile: Bool
        let currentUrl: String
        let platform: String
        let appVersion: String
        let count: Int

        enum CodingKeys: String, CodingKey {
            case processPersonProfile = "$process_person_profile"
            case currentUrl = "$current_url"
            case platform
            case appVersion = "app_version"
            case count
        }
    }

    private func forwardToPostHog(_ events: [TelemetryEvent]) async {
        guard let key = config.posthogKey?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty else { return }
        let rawHost = (config.posthogHost ?? "https://us.i.posthog.com").trimmingCharacters(in: .whitespacesAndNewlines)
        let host = rawHost.hasSuffix("/") ? String(rawHost.dropLast()) : rawHost
        guard let url = URL(string: "\(host)/batch/") else { return }

        let iso = now().formatted(.iso8601)
        let items = events.map { ev in
            PostHogItem(
                event: ev.event,
                distinct_id: sessionId,
                timestamp: iso,
                properties: PostHogProps(
                    processPersonProfile: false,
                    currentUrl: ev.route,
                    platform: platform,
                    appVersion: appVersion,
                    count: ev.count
                )
            )
        }
        guard let body = try? JSONEncoder().encode(PostHogBatch(api_key: key, batch: items)) else { return }
        try? await postExternal(url, "application/json", body)
    }

    private struct SentryEnvelopeHeader: Encodable {
        let event_id: String
        let dsn: String
        let sent_at: String
    }

    private struct SentryItemHeader: Encodable {
        let type: String
    }

    private struct SentryExceptionValue: Encodable {
        let type: String
        let value: String
    }

    private struct SentryExceptionWrapper: Encodable {
        let values: [SentryExceptionValue]
    }

    private struct SentryPayload: Encodable {
        let event_id: String
        let level: String
        let platform: String
        let release: String
        let tags: [String: String]
        let exception: SentryExceptionWrapper
        let extra: [String: String]?
    }

    private func forwardToSentry(
        errorName: String,
        message: String,
        route: String,
        version: String,
        scrubbedStack: String?
    ) async {
        guard let target = sentryTarget else { return }
        var comps = URLComponents(url: target.endpoint, resolvingAgainstBaseURL: false)
        comps?.queryItems = [
            URLQueryItem(name: "sentry_key", value: target.publicKey),
            URLQueryItem(name: "sentry_version", value: "7"),
        ]
        guard let url = comps?.url else { return }

        let eventId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let iso = now().formatted(.iso8601)
        let encoder = JSONEncoder()

        let envHeader = SentryEnvelopeHeader(event_id: eventId, dsn: target.dsn, sent_at: iso)
        let itemHeader = SentryItemHeader(type: "event")
        let payload = SentryPayload(
            event_id: eventId,
            level: "error",
            platform: "cocoa",
            release: "notes-app@\(version)",
            tags: ["platform": platform, "route": route],
            exception: SentryExceptionWrapper(values: [
                SentryExceptionValue(type: errorName, value: message.isEmpty ? errorName : message),
            ]),
            extra: scrubbedStack.map { ["stack": $0] }
        )

        guard let h1 = try? encoder.encode(envHeader),
              let h2 = try? encoder.encode(itemHeader),
              let h3 = try? encoder.encode(payload)
        else { return }

        let nl = Data([0x0A])
        var envelope = Data()
        envelope.append(h1)
        envelope.append(nl)
        envelope.append(h2)
        envelope.append(nl)
        envelope.append(h3)

        try? await postExternal(url, "application/x-sentry-envelope", envelope)
    }
}

public extension ServerAPI {
    /// Fetches optional public telemetry configuration (PostHog key/host, Sentry DSN) from `/api/config`.
    func telemetryConfig() async throws -> TelemetryConfig {
        try await json(TelemetryConfig.self, "/config", authenticated: false)
    }

    /// Sends a batch of allowlisted, metadata-only product analytics events.
    func sendTelemetryEvents(platform: String, events: [TelemetryEvent]) async throws {
        struct Body: Encodable {
            let platform: String
            let events: [TelemetryEvent]
        }
        let (_, status) = try await send("/telemetry/events", method: "POST", body: Body(platform: platform, events: events))
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    /// Reports a scrubbed, metadata-only client error or crash.
    func sendTelemetryError(platform: String, appVersion: String, route: String, errorName: String, message: String) async throws {
        struct Body: Encodable {
            let platform: String
            let appVersion: String
            let route: String
            let errorName: String
            let message: String
        }
        let (_, status) = try await send(
            "/telemetry/errors",
            method: "POST",
            body: Body(platform: platform, appVersion: appVersion, route: route, errorName: errorName, message: message)
        )
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }
}
