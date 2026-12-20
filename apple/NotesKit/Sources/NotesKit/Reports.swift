import Foundation

/// Problems and suggestions people send from inside the app, as the web's `domain/reports.ts`.
public enum ReportKind: String, Codable, Sendable, CaseIterable {
    case bug, idea
    public var label: String { self == .bug ? "Problem" : "Suggestion" }
}

/// One thing that happened before a report: a page opened, a request that failed, an error. `ago` in seconds.
public struct TrailStep: Codable, Sendable, Equatable {
    public var ago: Int
    public var kind: String
    public var what: String
    public init(ago: Int, kind: String, what: String) {
        self.ago = ago
        self.kind = kind
        self.what = what
    }
}

/// About the app and device, never what's in the notes: rows by heading, and what happened just before.
public struct ReportDetails: Codable, Sendable, Equatable {
    public var facts: [String: [String: JSONValue]]
    public var trail: [TrailStep]
    public init(facts: [String: [String: JSONValue]], trail: [TrailStep]) {
        self.facts = facts
        self.trail = trail
    }

    /// As plain text: what the person sees they're sending.
    public var text: String {
        var parts = facts.sorted { $0.key < $1.key }.map { heading, rows in
            ([heading] + rows.sorted { $0.key < $1.key }.map { "  \($0.key): \(Self.plain($0.value))" }).joined(separator: "\n")
        }
        if !trail.isEmpty {
            let steps = trail.map { "  \(Self.before($0.ago)) before, \($0.kind): \($0.what.replacingOccurrences(of: "\n", with: "\n    "))" }
            parts.append((["What happened before"] + steps).joined(separator: "\n"))
        }
        return parts.joined(separator: "\n\n")
    }

    private static func plain(_ v: JSONValue) -> String {
        switch v {
        case .string(let s): s
        case .bool(let b): String(b)
        case .int(let i): String(i)
        case .double(let d): String(d)
        default: ""
        }
    }

    private static func before(_ s: Int) -> String {
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(Int((Double(s) / 60).rounded()))m" }
        let h = (Double(s) / 360).rounded() / 10
        return h == h.rounded() ? "\(Int(h))h" : "\(h)h"
    }
}

/// A screenshot to send; `data` is base64.
public struct NewShot: Codable, Sendable {
    public var mime = "image/jpeg"
    public var width: Int
    public var height: Int
    public var data: String
    public init(width: Int, height: Int, data: String) {
        self.width = width
        self.height = height
        self.data = data
    }
}

public struct NewReport: Codable, Sendable {
    public var client_id: String
    public var kind: ReportKind
    public var body: String
    public var details: ReportDetails?
    public var platform: String
    public var version: String
    public var shots: [NewShot]
    public init(client_id: String, kind: ReportKind, body: String, details: ReportDetails?, platform: String, version: String, shots: [NewShot]) {
        self.client_id = client_id
        self.kind = kind
        self.body = body
        self.details = details
        self.platform = platform
        self.version = version
        self.shots = shots
    }
}

public struct ReportShot: Decodable, Sendable, Identifiable, Equatable {
    public let id: String
    public let width: Int
    public let height: Int
}

public struct ReportMessage: Decodable, Sendable, Identifiable {
    public let id: Int
    public let author: String
    public let body: String
    public let created_at: Int64
    public let shots: [ReportShot]?
}

public struct Report: Decodable, Sendable, Identifiable {
    public let id: Int
    public let kind: ReportKind
    public let body: String
    public let status: String
    public let platform: String?
    public let created_at: Int64
    /// Something new for the person who sent it.
    public let unread: Bool?
    public let shots: [ReportShot]?
    /// With one report asked for, these too.
    public let details: ReportDetails?
    public let messages: [ReportMessage]?

    public var resolved: Bool { status == "done" || status == "closed" }
    public var statusLabel: String {
        switch status {
        case "planned": "Planned"
        case "doing": "In progress"
        case "done": "Done"
        case "closed": "Closed"
        default: "Received"
        }
    }
}

/// What the server said to a report it didn't take, in words to show.
public struct ReportRefused: Error, Equatable {
    public let status: Int
    public let words: String?
    public init(status: Int, words: String? = nil) {
        self.status = status
        self.words = words
    }
}

public enum Reports {
    public static let words = 5000
    public static let shots = 4
    /// A screenshot's longest side, and the most bytes it's sent as.
    public static let shotSide = 2000
    public static let shotBytes = 700_000

    /// Trouble that passes: no connection, a session that ended, the server in trouble. Anything else it turned down.
    private static func passing(_ e: any Error) -> Bool {
        if let api = e as? APIError {
            switch api {
            case .offline, .signedOut: return true
            case .status(let code): return code >= 500
            }
        }
        return (e as? ReportRefused).map { $0.status >= 500 } == true
    }

    /// Sends a report, or keeps it to send later. True when it went; throws when the server turned it down.
    public static func sendOrKeep(_ report: NewReport, _ waiting: ReportsWaiting, send: @Sendable (NewReport) async throws -> Void) async throws -> Bool {
        do {
            try await send(report)
            return true
        } catch {
            guard passing(error) else { throw error }
            try waiting.keep(report)
            return false
        }
    }

    /// Sends what's waiting. Gives how many went. One sent twice is kept once by the server.
    public static func sendWaiting(_ waiting: ReportsWaiting, send: @Sendable (NewReport) async throws -> Void) async -> Int {
        var sent = 0
        for file in waiting.files {
            if Task.isCancelled { break }
            if let report = waiting.read(file) {
                do {
                    try await send(report)
                    sent += 1
                } catch {
                    if error is CancellationError || Task.isCancelled || passing(error) || (error as? ReportRefused)?.status == 429 { break }
                    // Turned down for good: asking again would only hold up the rest.
                }
            }
            try? FileManager.default.removeItem(at: file)
        }
        return sent
    }
}

/// Reports an account wrote without a connection, a file each, as their screenshots make them big.
public struct ReportsWaiting: Sendable {
    let folder: URL
    public init(_ folder: URL) { self.folder = folder }

    private static func safeFileName(_ clientId: String) -> String {
        let clean = String(clientId.unicodeScalars.filter {
            ($0.value >= 0x30 && $0.value <= 0x39) ||
            ($0.value >= 0x41 && $0.value <= 0x5A) ||
            ($0.value >= 0x61 && $0.value <= 0x7A) ||
            $0 == "-" || $0 == "_"
        }.prefix(80))
        return clean.isEmpty ? UUID().uuidString : clean
    }

    func keep(_ report: NewReport) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let target = folder.appending(path: "\(Self.safeFileName(report.client_id)).json")
        #if os(iOS)
        try JSON.encoder.encode(report).write(to: target, options: [.atomic, .completeFileProtection])
        #else
        try JSON.encoder.encode(report).write(to: target, options: .atomic)
        #endif
    }

    /// Oldest first.
    var files: [URL] {
        let all = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        func written(_ u: URL) -> Date { (try? u.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast }
        return all.filter { $0.pathExtension == "json" }.sorted { written($0) < written($1) }
    }

    func read(_ file: URL) -> NewReport? { (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(NewReport.self, from: $0) } }
    public func forget() { try? FileManager.default.removeItem(at: folder) }
}

/// What happened lately in the app (pages opened, requests that failed, errors), to go with a report when someone sends
/// one, as the web's `trail.ts`. Never what's in the notes: pages lose their search words, and errors what they quote.
public final class Trail: @unchecked Sendable {
    public static let shared = Trail()

    struct Step: Codable { let at: Date; let kind: String; let what: String }
    private let lock = NSLock()
    private var kept: [Step] = []
    private var file: URL?
    private let writing = DispatchQueue(label: "trail", qos: .utility)

    init() {}

    public func note(_ kind: String, _ what: String, at: Date = Date()) {
        let text = String(what.prefix(900))
        lock.lock()
        defer { lock.unlock() }
        // Said twice in a row (an error caught, then logged) is once.
        if text.isEmpty || (kept.last?.what == text && kept.last?.kind == kind) { return }
        // A request tried again and again keeps only its latest, so it can't push out everything else.
        if kind == "request" { kept.removeAll { $0.kind == kind && $0.what == text } }
        kept.append(Step(at: at, kind: kind, what: text))
        if kept.count > 60 { kept.removeFirst() }
        if let file {
            let now = kept
            writing.async { try? JSONEncoder().encode(now).write(to: file, options: .atomic) }
        }
    }

    /// Clears recorded steps (e.g., on account switch or sign-out).
    public func clear() {
        lock.lock()
        kept.removeAll()
        let currentFile = file
        lock.unlock()
        if let currentFile {
            writing.async { try? FileManager.default.removeItem(at: currentFile) }
        }
    }

    public func steps(at now: Date = Date()) -> [TrailStep] {
        lock.lock()
        defer { lock.unlock() }
        return Self.plain(kept, now)
    }

    private static func plain(_ steps: [Step], _ now: Date) -> [TrailStep] {
        steps.map { TrailStep(ago: max(0, Int(now.timeIntervalSince($0.at).rounded())), kind: $0.kind, what: $0.what) }
    }

    /// Keeps it in a file too, for after a crash, when nothing more can be written. Gives what the last time left there.
    public func keep(in file: URL, at: Date) -> [TrailStep] {
        let before = (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode([Step].self, from: $0) } ?? []
        try? FileManager.default.removeItem(at: file)
        lock.lock()
        self.file = file
        lock.unlock()
        return Self.plain(before, at)
    }

    /// An ID by its first letters: enough to see it's the same one again.
    public static func short(_ id: String) -> String { id.count > 12 ? "\(id.prefix(8))…" : id }

    /// A request's address: which one, never its query, fragment, hidden space, or bearer/invite tokens.
    static func plainRequest(_ path: String) -> String {
        let stripped = String(path.prefix { $0 != "?" && $0 != "#" })
        let redacted = Calls.redactCallTokens(in: Aliases.redactInviteTokens(in: stripped))
            .replacing((/\/vaults\/hidden\b/).ignoresCase(), with: "/vaults")
            .replacing((/(\/(?:invite-links|folder-invites|invites|shares|links|s|join-folder))\/[^\/]+/).ignoresCase()) { "\($0.output.1)/…" }
            .replacing((/(\/public\/(?:calls|calendar))\/[^\/]+/).ignoresCase()) { "\($0.output.1)/…" }
            .replacing((/(\/public)\/[^\/]+/).ignoresCase()) { "\($0.output.1)/…" }
            .replacing((/(\/telegram\/links)\/[^\/]+/).ignoresCase()) { "\($0.output.1)/…" }
            .replacing((/[^\s@%\/]+(?:@|%40)[^\s@%\/]+\.[^\s@%\/]+/).ignoresCase(), with: "…@…")
        return redacted.split(separator: "/", omittingEmptySubsequences: false).map { short(String($0)) }.joined(separator: "/")
    }

    /// What a page shows, by its filter, never a search's words or a tag's or space's name.
    public static func plainFilter(_ f: StreamFilter) -> String {
        let sort: String? = switch f.sort {
        case .written: nil
        case .group(let id): "sort \(short(id))"
        default: "sort \(f.sort)"
        }
        return [
            f.vaultId.map { "space \(short($0))" }, f.tagId.map { "tag \(short($0))" }, f.type.map { "type \($0)" }, f.status.map { "status \($0)" }, f.when.map { "when \($0)" },
            f.has.map { "has \($0)" }, f.board.map { "board \(short($0))" }, f.archived ? "archived" : nil, f.template ? "templates" : nil, f.reminder ? "reminders" : nil, f.across ? "across spaces" : nil, sort,
        ].compactMap(\.self).joined(separator: ", ")
    }

    /// An error's words without what they quote, addresses' queries, emails or whole IDs.
    public static func plainWords(_ words: String) -> String {
        let capped = String(words.prefix(2048))
        let quoteSentinel = "\u{E000}"
        let preQuotes = Calls.redactCallTokens(in: Aliases.redactInviteTokens(in: capped))
            .replacing((/JSON input:.*/).ignoresCase().dotMatchesNewlines(), with: "JSON input: …")
            // Scrub curly quotes first so nested straight quotes inside CocoaError messages ("The file “"secret"” …") don't split the outer quote.
            .replacing(/“[^”\n]*”/, with: quoteSentinel)
            .replacing(/"(?:\\.|[^"\\\n])*"|`[^`\n]*`/, with: quoteSentinel)
            .replacing((/"[^"\n]*$|“[^”\n]*$|`[^`\n]*$/).anchorsMatchLineEndings(), with: quoteSentinel)
        return TelemetryScrubber.scrubSingleQuotes(preQuotes, sentinel: quoteSentinel)
            .replacingOccurrences(of: quoteSentinel, with: "\"…\"")
            .replacing((/\bBearer\s+[A-Za-z0-9._~+\/=-]+/).ignoresCase(), with: "Bearer [redacted]")
            .replacing((/\b(?:access_token|refresh_token|id_token|client_secret|authorization|auth_token|api_key|secret|password|passwd|token|pin|code)\s*[:=]\s*[^\s,;&}"']+/).ignoresCase(), with: "[redacted]")
            .replacing(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/, with: "[jwt]")
            .replacing((/\b(?:wss?|file|notesapp(?:-dev)?):\/\/[^\s)"']+/).ignoresCase(), with: "url://…")
            .replacing(/(?:\/(?:Users|home)\/[^\s)"']+|[A-Za-z]:\\Users\\[^\s)"']+)/, with: "/path/…")
            .replacing((/(\/(?:s|join-folder|invite-links|folder-invites|invites|shares|links))\/[^\s?#\/"')]+/).ignoresCase()) { "\($0.output.1)/…" }
            .replacing((/(\/public\/(?:calls|calendar))\/[^\s?#\/"')]+/).ignoresCase()) { "\($0.output.1)/…" }
            .replacing((/(\/telegram\/links)\/[^\s?#\/"')]+/).ignoresCase()) { "\($0.output.1)/…" }
            .replacing((/\/vaults\/hidden\b/).ignoresCase(), with: "/vaults")
            .replacing(/\?\S+/, with: "?…")
            .replacing(/#\S+/, with: "#…")
            .replacing((/[^\s@%]+(?:@|%40)[^\s@%]+\.[^\s@%]+/).ignoresCase(), with: "…@…")
            .replacing(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/) { short(String($0.output)) }
    }

    public static func plainError(_ error: any Error) -> String { "\(type(of: error)): \(String(plainWords(String(describing: error)).prefix(400)))" }
}

public extension ServerAPI {
    private func report(_ path: String, _ method: String = "GET", _ body: (any Encodable)? = nil) async throws -> Data {
        let (data, status) = try await send(path, method: method, body: body)
        guard (200..<300).contains(status) else { throw ReportRefused(status: status, words: (try? JSONDecoder().decode([String: String].self, from: data))?["error"]) }
        return data
    }

    func sendReport(_ new: NewReport) async throws { _ = try await report("/reports", "POST", new) }

    /// How many of this account's reports have something new: an answer, or a change in where it stands.
    func reportsUnread() async throws -> Int {
        struct Summary: Decodable { let unread: Int }
        return try await json(Summary.self, "/reports/summary").unread
    }

    func reports() async throws -> [Report] {
        struct All: Decodable { let reports: [Report] }
        return try await json(All.self, "/reports").reports
    }

    func report(_ id: Int) async throws -> Report { try JSONDecoder().decode(Report.self, from: await report("/reports/\(id)")) }

    func answerReport(_ id: Int, body: String, shots: [NewShot]) async throws -> Report {
        struct Body: Encodable { let body: String; let shots: [NewShot] }
        return try JSONDecoder().decode(Report.self, from: await report("/reports/\(id)/messages", "POST", Body(body: body, shots: shots)))
    }

    func deleteReport(_ id: Int) async throws { _ = try await report("/reports/\(id)", "DELETE", [String: String]()) }
    func reportShot(_ id: String) async throws -> Data { try await report("/reports/shots/" + Self.part(id)) }
}
