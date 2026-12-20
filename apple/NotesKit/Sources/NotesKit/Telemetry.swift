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
    public let route: String?
    public let count: Int

    public init(event: String, route: String? = nil, count: Int = 1) {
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
/// Mirrors `src/domain/telemetry.ts` and Android's `TelemetryScrubber`:
/// never allows note text, titles, search terms, space names, emails, URLs, queries,
/// raw entity IDs, or long tokens to leave the device.
public enum TelemetryScrubber {
    /// Strict allowlist of product events accepted by `/api/telemetry/events`.
    public static let productEvents: Set<String> = [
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
    ]

    private static let staticRoutes: Set<String> = [
        "/journal", "/calendar", "/timeline", "/photos", "/map", "/links", "/files",
        "/archive", "/trash", "/history", "/tags", "/vaults", "/folders", "/search",
        "/settings", "/feedback", "/admin", "/oauth/authorize", "/pair", "/today", "/upcoming",
    ]

    private static let settingsGroups: Set<String> = [
        "account", "features", "notifications", "appearance", "writing", "stickers", "privacy", "data", "delete",
    ]

    /// Maps a pathname to a canonical parameterized route template accepted by `/api/telemetry/*`.
    public static func normalizeRoute(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "/other" }
        let noQuery = String(trimmed.prefix { $0 != "?" && $0 != "#" })
        let stripped = noQuery.replacing(/\/+$/, with: "")
        let path = stripped.isEmpty ? "/" : stripped
        if path == "/" { return "/journal" }
        if staticRoutes.contains(path) { return path }
        if path.hasPrefix("/settings/") {
            let rest = path.dropFirst("/settings/".count)
            let group = String(rest.prefix { $0 != "/" })
            return settingsGroups.contains(group) ? "/settings/\(group)" : "/settings/:group"
        }
        if path.hasPrefix("/journal/") { return "/journal/:id" }
        if path.hasPrefix("/vault/") { return "/vault/:id" }
        if path == "/vaults/new" || path == "/vaults/spaces" { return path }
        if path == "/vaults/hidden" || path.hasPrefix("/vaults/") { return "/vaults" }
        if path.hasPrefix("/folders/") { return "/folders/:id" }
        if path.hasPrefix("/feedback/") { return "/feedback/:id" }
        if path.hasPrefix("/card/") {
            return path.hasSuffix("/history") ? "/card/:id/history" : "/card/:id"
        }
        if path.hasPrefix("/day/") { return "/day/:date" }
        if path.hasPrefix("/s/") { return "/s/:token" }
        if path.hasPrefix("/call/") { return "/call/:token" }
        if path.hasPrefix("/join/") { return "/join/:token" }
        if path.hasPrefix("/join-folder/") { return "/join-folder/:token" }
        if path.hasPrefix("/invite-links/") { return "/invite-links/:token" }
        if path.hasPrefix("/folder-invites/") { return "/folder-invites/:token" }
        if path.hasPrefix("/public/calls/") { return "/public/calls/:token" }
        if path.hasPrefix("/public/calendar/") { return "/public/calendar/:token" }
        if path.hasPrefix("/public/") { return "/public/:token" }
        return "/other"
    }

    /// Maps a human-readable `Trail` page step (from a saved crash trail) to a canonical route.
    public static func routeFromTrailLabel(_ label: String?) -> String {
        guard let lower = label?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !lower.isEmpty else {
            return "/other"
        }
        if lower.hasPrefix("/") { return normalizeRoute(lower) }
        if lower.contains("settings") { return "/settings" }
        if lower.contains("calendar") { return "/calendar" }
        if lower.contains("timeline") { return "/timeline" }
        if lower.contains("photo") { return "/photos" }
        if lower.contains("map") { return "/map" }
        if lower.contains("link") { return "/links" }
        if lower.contains("file") { return "/files" }
        if lower.contains("tag") { return "/tags" }
        if lower.contains("search") { return "/search" }
        if lower.contains("trash") { return "/trash" }
        if lower.contains("history") { return "/history" }
        if lower.contains("archive") { return "/archive" }
        if lower.contains("spaces") || lower.contains("vaults") { return "/vaults" }
        if lower.contains("space") || lower.contains("vault") { return "/vault/:id" }
        if lower.contains("journal") { return "/journal" }
        return "/other"
    }

    /// Cleans an error/exception class name into a safe short identifier.
    public static func scrubErrorName(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Error" }
        let cleaned = trimmed.replacing(/[^A-Za-z0-9_.-]/, with: "")
        let limited = String(cleaned.prefix(64))
        return limited.isEmpty ? "Error" : limited
    }

    /// Replaces single-quoted spans (closed or unclosed to end-of-line) without matching word apostrophes (e.g. `Couldn't`).
    internal static func scrubSingleQuotes(_ text: String, sentinel: String) -> String {
        let chars = Array(text)
        let n = chars.count
        var out = String()
        out.reserveCapacity(n)
        func isAsciiAlnum(_ c: Character) -> Bool { c.isASCII && (c.isLetter || c.isNumber) }
        var i = 0
        while i < n {
            let c = chars[i]
            if c == "'" && (i == 0 || !isAsciiAlnum(chars[i - 1])) {
                var j = i + 1
                var closed = false
                while j < n && chars[j] != "\n" && chars[j] != "\r" {
                    if chars[j] == "'" && (j + 1 >= n || !isAsciiAlnum(chars[j + 1])) {
                        j += 1
                        closed = true
                        break
                    }
                    j += 1
                }
                if closed || i == 0 || " \t=:(,".contains(chars[i - 1]) {
                    out.append(sentinel)
                    i = j
                    continue
                }
            }
            out.append(c)
            i += 1
        }
        return out
    }

    /// Strips quoted text, URLs, query strings, emails, UUIDs, and long tokens from an error message.
    public static func scrubMessage(_ raw: String?) -> String {
        guard let raw else { return "Unknown error" }
        let capped = String(raw.prefix(2048))
        let firstLineRaw = String(capped.prefix { $0 != "\n" && $0 != "\r" })
        let firstLine = firstLineRaw.replacing(/[\x00-\x1F\x7F]/, with: " ")
        let quoteSentinel = "\u{E000}"
        let preQuotes = Calls.redactCallTokens(in: Aliases.redactInviteTokens(in: firstLine))
            .replacing((/JSON input:.*/).ignoresCase(), with: "JSON input: …")
            .replacing(/“[^”\n]*”/, with: quoteSentinel)
            .replacing(/"(?:\\.|[^"\\\n])*"|`[^`\n]*`/, with: quoteSentinel)
            .replacing(/"[^"\n]*$|“[^”\n]*$|`[^`\n]*$/, with: quoteSentinel)
        let stripped = scrubSingleQuotes(preQuotes, sentinel: quoteSentinel)
            .replacingOccurrences(of: quoteSentinel, with: "\"…\"")
            .replacing((/\bBearer\s+[A-Za-z0-9._~+\/=-]+/).ignoresCase(), with: "Bearer [redacted]")
            .replacing((/\b(?:access_token|refresh_token|id_token|client_secret|authorization|auth_token|api_key|secret|password|passwd|token|pin|code)\s*[:=]\s*[^\s,;&}"']+/).ignoresCase(), with: "[redacted]")
            .replacing(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/, with: "[jwt]")
            .replacing((/https?:\/\/[^\s)"']+/).ignoresCase(), with: "https://…")
            .replacing((/\b(?:wss?|file|notesapp(?:-dev)?):\/\/[^\s)"']+/).ignoresCase(), with: "url://…")
            .replacing(/(?:\/(?:Users|home)\/[^\s)"']+|[A-Za-z]:\\Users\\[^\s)"']+)/, with: "/path/…")
            .replacing((/\/(?:s|join|join-folder|call|invite-links|folder-invites|invites|shares|links)\/[^\s?#\/"')]+/).ignoresCase(), with: "/[redacted]")
            .replacing((/\/public\/(?:calls|calendar)\/[^\s?#\/"')]+/).ignoresCase(), with: "/public/[redacted]")
            .replacing((/\/telegram\/links\/[^\s?#\/"')]+/).ignoresCase(), with: "/telegram/links/[redacted]")
            .replacing((/\/vaults\/hidden\b/).ignoresCase(), with: "/vaults")
            .replacing(/\?[^\s#]+/, with: "?…")
            .replacing(/#[^\s)"']+/, with: "#…")
            .replacing((/[^\s@%]+(?:@|%40)[^\s@%]+\.[^\s@%]+/).ignoresCase(), with: "…@…")
            .replacing(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/, with: ":id")
            .replacing(/[A-Za-z0-9_-]{24,}/, with: ":token")
            .replacing(/[A-Za-z0-9+\/=_-]{32,}/, with: ":token")
            .replacing(/\s+/, with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let limited = String(stripped.prefix(120))
        return limited.isEmpty ? "Unknown error" : limited
    }

    /// Scrubs each line of a stack trace or crash log so no PII or quoted text escapes.
    public static func scrubStack(_ raw: String, maxLength: Int = 1200) -> String {
        let lines = raw
            .split(whereSeparator: \.isNewline)
            .prefix(12)
            .map { scrubMessage(String($0)) }
            .filter { !$0.isEmpty }
        return String(lines.joined(separator: "\n").prefix(maxLength))
    }

    private static func isSafeCrashName(_ candidate: String) -> Bool {
        guard !candidate.isEmpty, candidate.count <= 48 else { return false }
        guard let first = candidate.first, first.isASCII, first.isLetter || first == "_" else { return false }
        let words = candidate.split(whereSeparator: \.isWhitespace)
        guard words.count <= 2 else { return false }
        return candidate.allSatisfy { ch in
            ch.isASCII && (ch.isLetter || ch.isNumber || ch == "_" || ch == "." || ch == "-" || ch == " ")
        }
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
            let prefix = String(first[..<colon]).trimmingCharacters(in: .whitespacesAndNewlines)
            if isSafeCrashName(prefix) {
                let name = scrubErrorName(prefix)
                let rest = String(first[first.index(after: colon)...])
                return (name, scrubMessage(rest))
            }
            return ("NativeCrash", scrubMessage(first))
        }
        let token = first.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? ""
        let name = isSafeCrashName(token) ? scrubErrorName(token) : "NativeCrash"
        return (name, scrubMessage(first))
    }

    /// Parses an HTTPS Sentry DSN (`https://<key>@<host>[/<prefix>]/<projectId>`).
    public static func parseSentryDsn(_ raw: String?) -> SentryTarget? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let comps = URLComponents(string: trimmed),
              comps.scheme?.lowercased() == "https",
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
        guard let endpoint = URL(string: "https://\(host)\(portPart)\(prefix)/api/\(projectId)/envelope/") else {
            return nil
        }
        return SentryTarget(endpoint: endpoint, publicKey: publicKey, dsn: trimmed)
    }

    /// Validates an optional PostHog host, enforcing HTTPS and falling back to the US cloud ingest host.
    public static func normalizePostHogHost(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let comps = URLComponents(string: trimmed),
              comps.scheme?.lowercased() == "https",
              let host = comps.host, !host.isEmpty,
              comps.user == nil, comps.password == nil,
              comps.query == nil, comps.fragment == nil,
              host.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") })
        else {
            return "https://us.i.posthog.com"
        }
        let portPart = comps.port.map { ":\($0)" } ?? ""
        let cleanPath = comps.path.replacing(/\/+$/, with: "")
        return "https://\(host)\(portPart)\(cleanPath)"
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
        let route: String?
        var count: Int
    }

    private var posthogKey: String?
    private var posthogHost = "https://us.i.posthog.com"
    private var sentryTarget: SentryTarget?
    private var pending: [String: PendingEntry] = [:]
    private var recentErrors: [String: TimeInterval] = [:]
    private var errorWindowStart: TimeInterval = 0
    private var errorWindowCount = 0
    private let sessionId = UUID().uuidString.lowercased()

    private static let dedupWindowSeconds: TimeInterval = 60
    private static let maxErrorsPerMinute = 8
    private static let autoFlushBatchSize = 12
    private static let maxBucketCount = 50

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
        let trimmedKey = next.posthogKey?.trimmingCharacters(in: .whitespacesAndNewlines)
        posthogKey = (trimmedKey?.isEmpty == false) ? trimmedKey : nil
        posthogHost = TelemetryScrubber.normalizePostHogHost(next.posthogHost)
        sentryTarget = TelemetryScrubber.parseSentryDsn(next.sentryDsn)
    }

    /// Queues an allowlisted product event for batched delivery.
    /// Route is attached only on `page_viewed` (matching Web, Android, and server rollups).
    public func track(_ event: String, route: String? = nil) async {
        guard isEnabled(), TelemetryScrubber.productEvents.contains(event) else { return }
        let normalizedRoute = event == "page_viewed" ? TelemetryScrubber.normalizeRoute(route) : nil
        let key = "\(event)\u{0000}\(normalizedRoute ?? "")"
        if var existing = pending[key] {
            existing.count = min(Self.maxBucketCount, existing.count + 1)
            pending[key] = existing
        } else {
            pending[key] = PendingEntry(event: event, route: normalizedRoute, count: 1)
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

        let dedupKey = "\(normalizedRoute)\u{0000}\(cleanName)\u{0000}\(cleanMessage)"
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

        let cleanStack = scrubbedStack
            .map { TelemetryScrubber.scrubStack($0) }
            .flatMap { $0.isEmpty ? nil : $0 }

        await forwardToSentry(
            errorName: cleanName,
            message: cleanMessage,
            route: normalizedRoute,
            version: cleanVersion,
            scrubbedStack: cleanStack,
            timestampSeconds: Int64(ts)
        )
    }

    /// Reports a native crash saved by `Crashes.watch()` on the previous launch.
    public func reportSavedCrash(rawError: String, crashVersion: String? = nil, lastRoute: String? = nil) async {
        let (name, msg) = TelemetryScrubber.splitCrashHeader(rawError)
        let stack = TelemetryScrubber.scrubStack(rawError)
        await reportError(
            errorName: name,
            rawMessage: msg,
            route: lastRoute ?? "/other",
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
        let properties: PostHogProps
        let timestamp: String
    }

    private struct PostHogProps: Encodable {
        let distinctId: String
        let processPersonProfile: Bool
        let platform: String
        let appVersion: String
        let route: String?
        let count: Int?

        enum CodingKeys: String, CodingKey {
            case distinctId = "distinct_id"
            case processPersonProfile = "$process_person_profile"
            case platform
            case appVersion = "app_version"
            case route
            case count
        }
    }

    private func forwardToPostHog(_ events: [TelemetryEvent]) async {
        guard let key = posthogKey, let url = URL(string: "\(posthogHost)/batch/") else { return }

        let iso = now().formatted(.iso8601)
        let items = events.map { ev in
            PostHogItem(
                event: ev.event,
                properties: PostHogProps(
                    distinctId: sessionId,
                    processPersonProfile: false,
                    platform: platform,
                    appVersion: appVersion,
                    route: ev.route,
                    count: ev.count > 1 ? ev.count : nil
                ),
                timestamp: iso
            )
        }
        guard let body = try? JSONEncoder().encode(PostHogBatch(api_key: key, batch: items)) else { return }
        try? await postExternal(url, "application/json", body)
    }

    private struct SentryEnvelopeHeader: Encodable {
        let event_id: String
        let sent_at: String
        let dsn: String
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
        let timestamp: Int64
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
        scrubbedStack: String?,
        timestampSeconds: Int64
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

        let envHeader = SentryEnvelopeHeader(event_id: eventId, sent_at: iso, dsn: target.dsn)
        let itemHeader = SentryItemHeader(type: "event")
        let payload = SentryPayload(
            event_id: eventId,
            timestamp: timestampSeconds,
            level: "error",
            platform: "cocoa",
            release: version,
            tags: ["app_platform": platform, "route": route],
            exception: SentryExceptionWrapper(values: [
                SentryExceptionValue(type: errorName, value: message),
            ]),
            extra: scrubbedStack.map { ["scrubbed_stack": $0] }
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
        envelope.append(nl)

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
