import CryptoKit
import Darwin
import Foundation
@testable import Notes
@testable import NotesKit
import Synchronization
import XCTest

#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// Minimal loopback HTTP/1.1 server speaking `notes-app`'s `/api/...` routes so `NotesTests` can exercise real
/// `AppModel`, `SyncEngine`, `ServerAPI`, `Repository` (SQLite), `Keychain`, `Attachments`, and `PhotoPeopleService`.
final class FakeNotesHttpServer: Sendable {
    struct State: Sendable {
        var reminders: [EntryReminderItem] = []
        /// Holds the answer about what's due back, the server having cleared it.
        var holdsDue = false
        var account: Account
        var samAccount: Account
        var vaults: [Vault]
        var samVaults: [Vault]
        var records: [String: CardRecord] = [:]
        var attachments: [String: Data] = [:]
        var commentsByCard: [String: [CardComment]] = [:]
        var spaceEventsByVault: [String: [SpaceEvent]] = [:]
        var chatFolders: [ChatFolder] = []
        var drafts: [String: ServerAPI.ServerDraft] = [:]
        var draftClock: Int64 = 10
        var feedReads: [String: FeedReadChange] = [:]
        var privacy = ChatPrivacy(shareOnline: true, shareRead: true, avatar: nil, googlePicture: nil)
        var onlineVaultIds: [String] = []
        var presenceByVault: [String: SpacePresenceResponse] = [:]
        var reportedReadByVault: [String: Int64] = [:]
        var typingEvents: [(vaultId: String, typing: Bool)] = []
        var inviteLinksByVault: [String: [VaultInviteLink]] = [:]
        var joinPreviewsByToken: [String: InviteLinkPreview] = [:]
        var joinedAliasByToken: [String: (anonymous: Bool, alias: String?)] = [:]
        var aiActivityResponse = AiActivityResponse()
        var seq: Int64 = 0
        var requests: [(method: String, path: String)] = []
        var callsById: [String: CallSession] = [:]
        var feedsByVault: [String: [SpaceFeedItem]] = [:]
        var shortMediaByUrl: [String: ShortMediaResolveResponse] = [:]
        var shortMediaCalls: [(url: String, password: String?, candidates: [String]?)] = []
        var fetchImageCalls: [String] = []
        var feedDigestCalls = 0
        /// The `private` each asked with: nil when it wasn't sent.
        var feedDigestPrivate: [String?] = []
        var feedEnrichments: [FeedCardAi] = []
        var feedEnrichCalls: [(cardIds: [String], lang: String?, force: Bool)] = []
        var feedVotes: [String: Int] = [:]
        var feedSaved: [String: Int64] = [:]
        var feedConfiguredSources: [FeedConfiguredSource] = []
        var failNextFeedFeedback = false
        var feedBatchEvents: [[FeedFeedbackEvent]] = []
        var feedPasses: [String: FeedPass]?
        var feedRefetchCalls: [(vaultId: String, cardId: String)] = []
        var feedAskCalls: [(question: String, vaultId: String?, lang: String?)] = []
        var feedBriefingCalls: [(windowKey: String, vaultId: String?, lang: String?, force: Bool)] = []
        var feedLogsByVault: [String: [FeedFetchLogItem]] = [:]
        var feedTasteProfile = FeedTasteProfile(
            lang: "",
            interestPrompt: "",
            labelWeights: [:],
            authorWeights: [:],
            kindWeights: [:],
            sourceWeights: [:],
            learnedLabels: [:],
            learnedAuthors: [:],
            learnedKinds: [:],
            learnedKeywords: [:],
            sourceStats: [:],
            posVec: nil,
            negVec: nil,
            readingBudget: FeedReadingBudget(emaDailyReads: 12, todayDay: "2026-12-21", todayReads: 4),
            serendipity: 0.15,
            autoDigest: false,
            autoDigestSources: nil,
            autoSummarizePosts: false,
            autoSummarizePostSources: [],
            autoSummarizeComments: false,
            autoSummarizeSources: nil,
            morningBriefingHour: nil,
            tzOffsetMinutes: 480,
            timeZone: "Asia/Taipei",
            morningBriefingPush: false,
            lastMorningBriefingDay: "",
            checkinDismissedAt: 0,
            updatedAt: 1
        )
        var features: UserFeaturesState = FeatureFlags.defaultState()
        var forceStatusOnSync: Int? = nil
        var conflictOnNextPush = false
        var conflictCardIds: Set<String> = []
        var closed = false
    }

    private let state: Mutex<State>
    private let listenFD: Int32
    let port: UInt16
    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }

    init(accountId: String = "u-test-\(UUID().uuidString.prefix(8).lowercased())") throws {
        let primary = Self.makeAccount(id: accountId, email: "\(accountId)@example.com", name: "Demo User")
        let samId = "sam-\(accountId)"
        let sam = Self.makeAccount(id: samId, email: "\(samId)@example.com", name: "Sam")
        let initialVaults = [
            Self.makeVault(id: Vault.quickNotesId(of: accountId), name: "Quick notes", ownerId: accountId),
            Self.makeVault(id: "vault-\(accountId)", name: "Personal", ownerId: accountId),
        ]
        let initialSamVaults = [
            Self.makeVault(id: Vault.quickNotesId(of: samId), name: "Quick notes", ownerId: samId),
            Self.makeVault(id: "vault-\(samId)", name: "Personal", ownerId: samId),
        ]
        self.state = Mutex(State(
            account: primary,
            samAccount: sam,
            vaults: initialVaults,
            samVaults: initialSamVaults
        ))

        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw POSIXError(.EIO) }
        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindRes == 0, Darwin.listen(fd, 64) == 0 else {
            Darwin.close(fd)
            throw POSIXError(.EADDRINUSE)
        }

        var bound = sockaddr_in()
        var boundLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameRes = withUnsafeMutablePointer(to: &bound) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(fd, $0, &boundLen)
            }
        }
        guard nameRes == 0 else {
            Darwin.close(fd)
            throw POSIXError(.EIO)
        }
        self.listenFD = fd
        self.port = UInt16(bigEndian: bound.sin_port)

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.acceptLoop()
        }
    }

    deinit {
        close()
    }

    func close() {
        let shouldClose = state.withLock { s -> Bool in
            if s.closed { return false }
            s.closed = true
            return true
        }
        if shouldClose {
            Darwin.shutdown(listenFD, SHUT_RDWR)
            Darwin.close(listenFD)
        }
    }

    func withState<T: Sendable>(_ body: (inout State) -> T) -> T {
        state.withLock { body(&$0) }
    }

    func snapshot() -> State {
        state.withLock { $0 }
    }

    // MARK: - Factories

    static func makeAccount(id: String, email: String, name: String, picture: String? = nil) -> Account {
        var obj: [String: JSONValue] = ["id": .string(id), "email": .string(email), "name": .string(name)]
        if let picture { obj["picture"] = .string(picture) }
        return try! JSONDecoder().decode(Account.self, from: try! JSONEncoder().encode(JSONValue.object(obj)))
    }

    static func makeVault(
        id: String,
        name: String,
        ownerId: String,
        lock: Vault.Lock = .none,
        pin: JSONValue? = nil,
        encryption: JSONValue? = nil,
        hidden: Bool = false,
        lockedDisplay: Vault.LockedDisplay? = nil,
        role: Vault.Role? = .owner,
        members: Int? = 1,
        withheld: Bool? = nil,
        chat: Vault.ChatSettings? = nil,
        createdAt: Int64 = 1_000
    ) -> Vault {
        var obj: [String: JSONValue] = [
            "id": .string(id),
            "name": .string(name),
            "owner_id": .string(ownerId),
            "lock": .string(lock.rawValue),
            "ai_access": .string("off"),
            "created_at": .int(createdAt),
            "hidden": .bool(hidden),
        ]
        if let pin { obj["pin"] = pin }
        if let encryption { obj["encryption"] = encryption }
        if let lockedDisplay, let encoded = try? JSONEncoder().encode(lockedDisplay), let decoded = try? JSONDecoder().decode(JSONValue.self, from: encoded) {
            obj["locked_display"] = decoded
        }
        if let role { obj["role"] = .string(role.rawValue) }
        if let members { obj["members"] = .int(Int64(members)) }
        if let withheld { obj["withheld"] = .bool(withheld) }
        if let chat, let encoded = try? JSONEncoder().encode(chat), let decoded = try? JSONDecoder().decode(JSONValue.self, from: encoded) {
            obj["chat"] = decoded
        }
        return try! JSONDecoder().decode(Vault.self, from: try! JSONEncoder().encode(JSONValue.object(obj)))
    }

    static func makeSessionInfo(user: Account, vaults: [Vault], token: String? = nil) -> SessionInfo {
        struct Wire: Encodable { let user: Account; let vaults: [Vault]; let token: String? }
        let data = try! JSONEncoder().encode(Wire(user: user, vaults: vaults, token: token))
        return try! JSONDecoder().decode(SessionInfo.self, from: data)
    }

    // MARK: - Socket Handling

    private func acceptLoop() {
        while true {
            var clientAddr = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.accept(listenFD, $0, &len)
                }
            }
            if clientFD < 0 {
                if state.withLock({ $0.closed }) { break }
                continue
            }
            if state.withLock({ $0.closed }) {
                Darwin.close(clientFD)
                break
            }
            var noSigPipe: Int32 = 1
            setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.handleClient(clientFD)
            }
        }
    }

    private func handleClient(_ fd: Int32) {
        defer { Darwin.close(fd) }
        guard let req = readRequest(fd) else { return }
        let (status, contentType, body) = route(method: req.method, target: req.target, auth: req.auth, body: req.body)
        while req.target.contains("/deliver-due"), snapshot().holdsDue { usleep(10_000) }
        let header = "HTTP/1.1 \(status) OK\r\nContent-Type: \(contentType)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        var response = Data(header.utf8)
        response.append(body)
        writeAll(fd, response)
    }

    private struct RawRequest {
        let method: String
        let target: String
        let auth: String?
        let body: Data
    }

    private func readRequest(_ fd: Int32) -> RawRequest? {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        let headerEnd = Data("\r\n\r\n".utf8)
        var splitRange: Range<Data.Index>?
        while splitRange == nil {
            let n = Darwin.read(fd, &chunk, chunk.count)
            if n <= 0 { return nil }
            buffer.append(contentsOf: chunk[0..<n])
            splitRange = buffer.range(of: headerEnd)
            if buffer.count > 1_048_576 { return nil }
        }
        guard let split = splitRange else { return nil }
        let headerData = buffer.subdata(in: buffer.startIndex..<split.lowerBound)
        guard let headerText = String(data: headerData, encoding: .utf8) else { return nil }
        let lines = headerText.components(separatedBy: "\r\n")
        guard let reqLine = lines.first else { return nil }
        let parts = reqLine.split(separator: " ")
        guard parts.count >= 2 else { return nil }
        let method = String(parts[0])
        let target = String(parts[1])

        var contentLength = 0
        var auth: String?
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                if key == "content-length" { contentLength = Int(val) ?? 0 }
                if key == "authorization" { auth = val }
            }
        }
        var body = buffer.subdata(in: split.upperBound..<buffer.endIndex)
        while body.count < contentLength {
            let need = min(chunk.count, contentLength - body.count)
            let n = Darwin.read(fd, &chunk, need)
            if n <= 0 { break }
            body.append(contentsOf: chunk[0..<n])
        }
        if body.count > contentLength { body = body.prefix(contentLength) }
        return RawRequest(method: method, target: target, auth: auth, body: body)
    }

    private func writeAll(_ fd: Int32, _ data: Data) {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var sent = 0
            while sent < data.count {
                let n = Darwin.write(fd, base.advanced(by: sent), data.count - sent)
                if n <= 0 { break }
                sent += n
            }
        }
    }

    // MARK: - API Router

    private func route(method: String, target: String, auth: String?, body: Data) -> (Int, String, Data) {
        let parts = target.split(separator: "?", maxSplits: 1)
        let path = String(parts[0])
        let query = parts.count > 1 ? String(parts[1]) : ""
        let isSam = auth == "Bearer sam-token" || query.contains("as=sam")

        return state.withLock { s in
            s.requests.append((method, target))

            if let forced = s.forceStatusOnSync,
               path.hasPrefix("/api/sync/pull") || path.hasPrefix("/api/sync/push") || path == "/api/me" {
                return (forced, "application/json", Data(#"{"error":"forced"}"#.utf8))
            }

            if path == "/api/entry-reminders" && method == "GET" {
                struct Res: Encodable { let reminders: [EntryReminderItem]; let scheduled: [String]; let serverNow: Int64 }
                return encodeJSON(Res(reminders: s.reminders, scheduled: [], serverNow: Int64(Date().timeIntervalSince1970 * 1000)))
            }

            if path == "/api/entry-reminders/deliver-due" {
                let now = Int64(Date().timeIntervalSince1970 * 1000)
                let due = s.reminders.filter { $0.remindAt <= now }.count
                s.reminders.removeAll { $0.remindAt <= now }
                return (200, "application/json", Data(#"{"published":0,"reminded":\#(due)}"#.utf8))
            }

            if path == "/api/demo-session/app" && method == "POST" {
                let info = Self.makeSessionInfo(
                    user: isSam ? s.samAccount : s.account,
                    vaults: isSam ? s.samVaults : s.vaults,
                    token: isSam ? "sam-token" : "demo-token"
                )
                return encodeJSON(info)
            }

            if path == "/api/me" {
                let info = Self.makeSessionInfo(
                    user: isSam ? s.samAccount : s.account,
                    vaults: isSam ? s.samVaults : s.vaults
                )
                return encodeJSON(info)
            }

            if path == "/api/me/features" {
                if method == "PUT" {
                    struct UpdateBody: Decodable {
                        let overrides: [String: Bool]?
                        let goals: [String]?
                    }
                    if let parsed = try? JSONDecoder().decode(UpdateBody.self, from: body) {
                        s.features = FeatureFlags.applyOptimistic(
                            current: s.features,
                            overridesPatch: parsed.overrides,
                            goalsPatch: parsed.goals
                        )
                    }
                }
                return encodeJSON(s.features)
            }

            if path == "/api/shared" {
                let resp = SharedResponse(cards: [], vaults: [], comments: [], folders: s.chatFolders, notify_default: .all)
                return encodeJSON(resp)
            }

            if path == "/api/sync/events" {
                return (200, "text/event-stream", Data(": ok\n\n".utf8))
            }

            if path == "/api/sync/pull" {
                let since = queryParam("since", in: query).flatMap(Int64.init) ?? 0
                let activeVaults = isSam ? s.samVaults : s.vaults
                let reachable = Set(activeVaults.filter { $0.withheld != true }.map(\.id))
                let pulled = s.records.values
                    .filter { $0.seq > since && reachable.contains($0.vault_id) }
                    .sorted { $0.seq < $1.seq }
                let resp = PullResponse(records: pulled, gone: [], next: s.seq, more: false)
                return encodeJSON(resp)
            }

            if path == "/api/sync/push" && method == "POST" {
                struct PushBody: Decodable { let records: [CardRecord] }
                guard let req = try? JSONDecoder().decode(PushBody.self, from: body) else {
                    return (400, "application/json", Data(#"{"error":"bad json"}"#.utf8))
                }
                let activeVaults = isSam ? s.samVaults : s.vaults
                var results: [JSONValue] = []
                for rec in req.records {
                    guard let v = activeVaults.first(where: { $0.id == rec.vault_id }),
                          v.withheld != true, v.role != .viewer else {
                        results.append(["id": .string(rec.id), "status": "refused"])
                        continue
                    }
                    let targetedConflict = s.conflictCardIds.remove(rec.id) != nil
                    if (targetedConflict || s.conflictOnNextPush), let existing = s.records[rec.id] {
                        if !targetedConflict { s.conflictOnNextPush = false }
                        let encoded = (try? JSONEncoder().encode(existing)).flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) } ?? .null
                        results.append(["id": .string(rec.id), "status": "conflict_server_won", "server": encoded])
                    } else {
                        s.seq += 1
                        let stored = CardRecord(
                            id: rec.id, vault_id: rec.vault_id, updated_at: rec.updated_at,
                            deleted: rec.deleted, seq: s.seq, payload: rec.payload
                        )
                        s.records[rec.id] = stored
                        results.append(["id": .string(rec.id), "status": "ok", "seq": .int(s.seq)])
                    }
                }
                return encodeJSON(JSONValue.object(["results": .array(results)]))
            }

            if path == "/api/vaults" && method == "POST" {
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                let owner = isSam ? s.samAccount.id : s.account.id
                let id = obj["id"]?.stringValue ?? "v-\(UUID().uuidString.prefix(8).lowercased())"
                let name = obj["name"]?.stringValue ?? "Untitled space"
                let hasPin = obj["pin"].map { !$0.isNull } ?? false
                let enc = obj["encryption"].flatMap { $0.isNull ? nil : $0 }
                let lock: Vault.Lock = (hasPin || enc != nil) ? .pin : .none
                let hidden = obj["hidden"]?.boolValue ?? false
                let v = Self.makeVault(id: id, name: name, ownerId: owner, lock: lock, pin: hasPin ? obj["pin"] : nil, encryption: enc, hidden: hidden)
                if isSam {
                    s.samVaults.removeAll { $0.id == id }
                    s.samVaults.append(v)
                } else {
                    s.vaults.removeAll { $0.id == id }
                    s.vaults.append(v)
                }
                return encodeJSON(v)
            }

            if path.hasPrefix("/api/vaults/") {
                let rest = String(path.dropFirst("/api/vaults/".count))
                if rest.hasSuffix("/feeds") {
                    let vid = String(rest.dropLast("/feeds".count))
                    if method == "GET" {
                        return encodeJSON(SpaceFeedListResponse(feeds: s.feedsByVault[vid] ?? []))
                    }
                    if method == "POST" {
                        let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                        let kind = obj["kind"]?.stringValue ?? "rss"
                        let platform = obj["platform"]?.stringValue ?? "rss"
                        let title = obj["title"]?.stringValue ?? (obj["pttBoard"]?.stringValue.map { "PTT \($0)" } ?? "Feed")
                        let url = obj["url"]?.stringValue ?? obj["pttBoard"]?.stringValue.map { "https://www.ptt.cc/bbs/\($0)/index.html" }
                        let interval = obj["intervalMinutes"]?.intValue.map(Int.init) ?? 30
                        let item = SpaceFeedItem(
                            id: "feed-\(UUID().uuidString.prefix(8))",
                            vaultId: vid,
                            kind: kind,
                            platform: platform,
                            url: url,
                            title: title,
                            intervalMinutes: interval,
                            nextPollAt: 1,
                            lastPolledAt: 1,
                            lastError: nil,
                            lastItemCount: kind == "rss" ? 3 : 0,
                            paused: false,
                            createdAt: 1,
                            updatedAt: 1
                        )
                        s.feedsByVault[vid, default: []].insert(item, at: 0)
                        let res = CreateSpaceFeedResponse(
                            feed: item,
                            imported: kind == "rss" ? 3 : nil,
                            skipped: kind == "rss" ? 0 : nil,
                            token: kind == "push" ? "push_tok_initial" : nil,
                            pushUrl: kind == "push" ? "\(self.baseURL.absoluteString)/api/feeds/push" : nil
                        )
                        return encodeJSON(res, status: 201)
                    }
                }
                if rest.hasSuffix("/feeds/clear") && method == "POST" {
                    let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                    let keepPinned = obj["keepPinned"]?.boolValue ?? true
                    return encodeJSON(ClearSpaceFeedResponse(cleared: 5, keptPinned: keepPinned ? 2 : 0, hasMore: false))
                }
                if rest.hasSuffix("/feeds/refetch-card") && method == "POST" {
                    let vid = String(rest.dropLast("/feeds/refetch-card".count))
                    let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                    let cid = obj["cardId"]?.stringValue ?? ""
                    s.feedRefetchCalls.append((vid, cid))
                    return encodeJSON(RefetchFeedCardResponse(ok: true, syncedAt: 1_760_000_123_000, updated: true, commentCount: 7))
                }
                if rest.hasSuffix("/feeds/logs") {
                    let vid = String(rest.dropLast("/feeds/logs".count))
                    if method == "GET" {
                        return encodeJSON(SpaceFeedLogsResponse(logs: s.feedLogsByVault[vid] ?? []))
                    }
                    if method == "DELETE" {
                        s.feedLogsByVault[vid] = []
                        return (200, "application/json", Data(#"{"ok":true}"#.utf8))
                    }
                }
                if let range = rest.range(of: "/feeds/") {
                    let vid = String(rest[..<range.lowerBound])
                    let tail = String(rest[range.upperBound...])
                    if tail.hasSuffix("/sync") && method == "POST" {
                        let fid = String(tail.dropLast("/sync".count))
                        if let list = s.feedsByVault[vid], let idx = list.firstIndex(where: { $0.id == fid }) {
                            var cur = list[idx]
                            cur = SpaceFeedItem(
                                id: cur.id, vaultId: cur.vaultId, kind: cur.kind, platform: cur.platform, url: cur.url,
                                title: cur.title, intervalMinutes: cur.intervalMinutes, nextPollAt: cur.nextPollAt,
                                lastPolledAt: 2, lastError: nil, lastItemCount: cur.lastItemCount + 2, paused: cur.paused,
                                createdAt: cur.createdAt, updatedAt: 2
                            )
                            s.feedsByVault[vid]?[idx] = cur
                            return encodeJSON(SyncSpaceFeedResponse(feed: cur, imported: 2, skipped: 0))
                        }
                        return (404, "application/json", Data(#"{"error":"feed not found"}"#.utf8))
                    }
                    let fid = tail
                    if method == "PATCH" {
                        let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                        if let list = s.feedsByVault[vid], let idx = list.firstIndex(where: { $0.id == fid }) {
                            let old = list[idx]
                            let nextPaused = obj["paused"]?.boolValue ?? old.paused
                            let nextTitle = obj["title"]?.stringValue ?? old.title
                            let rotated = obj["rotateToken"]?.boolValue == true
                            var nextUrl = old.url
                            if let minPush = obj["minPush"]?.intValue {
                                nextUrl = "https://www.ptt.cc/bbs/Stock/index.html#minPush=\(minPush)"
                            }
                            let updated = SpaceFeedItem(
                                id: old.id, vaultId: old.vaultId, kind: old.kind, platform: old.platform, url: nextUrl,
                                title: nextTitle, intervalMinutes: old.intervalMinutes, nextPollAt: old.nextPollAt,
                                lastPolledAt: old.lastPolledAt, lastError: old.lastError, lastItemCount: old.lastItemCount,
                                paused: nextPaused, createdAt: old.createdAt, updatedAt: old.updatedAt + 1
                            )
                            s.feedsByVault[vid]?[idx] = updated
                            return encodeJSON(CreateSpaceFeedResponse(
                                feed: updated,
                                imported: nil,
                                skipped: nil,
                                token: rotated ? "push_tok_rotated" : nil,
                                pushUrl: rotated ? "\(self.baseURL.absoluteString)/api/feeds/push" : nil
                            ))
                        }
                        return (404, "application/json", Data(#"{"error":"feed not found"}"#.utf8))
                    }
                    if method == "DELETE" {
                        s.feedsByVault[vid]?.removeAll { $0.id == fid }
                        return (200, "application/json", Data(#"{"ok":true}"#.utf8))
                    }
                }
                if rest.hasSuffix("/events") {
                    let vid = String(rest.dropLast("/events".count))
                    struct Res: Encodable { let events: [SpaceEvent] }
                    return encodeJSON(Res(events: s.spaceEventsByVault[vid] ?? []))
                }
                if rest.hasSuffix("/presence") {
                    let vid = String(rest.dropLast("/presence".count))
                    let resp = s.presenceByVault[vid] ?? SpacePresenceResponse(
                        shareOnline: s.privacy.shareOnline,
                        shareRead: s.privacy.shareRead,
                        members: [],
                        typing: []
                    )
                    return encodeJSON(resp)
                }
                if rest.hasSuffix("/read") && method == "POST" {
                    let vid = String(rest.dropLast("/read".count))
                    let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                    if let at = obj["at"]?.intValue {
                        s.reportedReadByVault[vid] = max(s.reportedReadByVault[vid] ?? 0, at)
                    }
                    return (200, "application/json", Data(#"{"ok":true}"#.utf8))
                }
                if rest.hasSuffix("/typing") && method == "POST" {
                    let vid = String(rest.dropLast("/typing".count))
                    let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                    let typing = obj["typing"]?.boolValue ?? true
                    s.typingEvents.append((vid, typing))
                    return (200, "application/json", Data(#"{"ok":true}"#.utf8))
                }
                if rest.hasSuffix("/invite-links") {
                    let vid = String(rest.dropLast("/invite-links".count))
                    if method == "GET" {
                        struct Resp: Encodable { let links: [VaultInviteLink] }
                        return encodeJSON(Resp(links: s.inviteLinksByVault[vid] ?? []))
                    }
                    if method == "POST" {
                        let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                        let role = obj["role"]?.stringValue.flatMap(Vault.Role.init(rawValue:)) ?? .editor
                        let allowAnon = obj["allowAnonymous"]?.boolValue ?? false
                        let maxUses = obj["maxUses"]?.intValue.map(Int.init)
                        let token = "tok_\(UUID().uuidString.prefix(8))"
                        let link = VaultInviteLink(
                            token: token,
                            role: role,
                            allowAnonymous: allowAnon,
                            createdAt: 1_000,
                            expiresAt: nil,
                            maxUses: maxUses,
                            uses: 0,
                            createdByName: s.account.name
                        )
                        s.inviteLinksByVault[vid, default: []].append(link)
                        struct Resp: Encodable { let link: VaultInviteLink; let links: [VaultInviteLink] }
                        return encodeJSON(Resp(link: link, links: s.inviteLinksByVault[vid] ?? []))
                    }
                }
                if let range = rest.range(of: "/invite-links/") {
                    let vid = String(rest[..<range.lowerBound])
                    let token = String(rest[range.upperBound...])
                    if method == "DELETE" {
                        s.inviteLinksByVault[vid]?.removeAll { $0.token == token }
                        struct Resp: Encodable { let links: [VaultInviteLink] }
                        return encodeJSON(Resp(links: s.inviteLinksByVault[vid] ?? []))
                    }
                }
                if let range = rest.range(of: "/members/") {
                    if method == "PATCH" {
                        return (200, "application/json", Data(#"{"members":[],"invites":[]}"#.utf8))
                    }
                }
                if rest.hasSuffix("/members") {
                    return (200, "application/json", Data(#"{"vault":{"id":"v","role":"owner"},"members":[],"invites":[]}"#.utf8))
                }
                if rest.hasSuffix("/comments") {
                    return (200, "application/json", Data(#"{"comments":[]}"#.utf8))
                }
                if rest.hasSuffix("/purge-plaintext") {
                    return (200, "application/json", Data(#"{"ok":true}"#.utf8))
                }
                if rest.hasSuffix("/ai-session") {
                    let vid = String(rest.dropLast("/ai-session".count))
                    guard let idx = s.vaults.firstIndex(where: { $0.id == vid }) else {
                        return (404, "application/json", Data(#"{"error":"not found"}"#.utf8))
                    }
                    var cur = s.vaults[idx]
                    if method == "POST" {
                        let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                        let accessRaw = obj["access"]?.stringValue ?? "read"
                        let ms = Int64(obj["minutes"]?.intValue ?? 5) * 60_000
                        let now = Int64(Date().timeIntervalSince1970 * 1000)
                        cur.ai_temp_access = Vault.AIAccess(rawValue: accessRaw) ?? .read
                        // As the server: `extend` adds to the time left of a running session, at most an hour from now.
                        if obj["extend"]?.boolValue == true, let running = cur.ai_access_until, running > now {
                            cur.ai_access_until = min(running + ms, now + 60 * 60_000)
                        } else {
                            cur.ai_access_until = now + ms
                        }
                        s.vaults[idx] = cur
                        return encodeJSON(cur)
                    }
                    if method == "DELETE" {
                        cur.ai_temp_access = nil
                        cur.ai_access_until = nil
                        s.vaults[idx] = cur
                        return encodeJSON(cur)
                    }
                }
                let vid = rest
                if method == "DELETE" {
                    let removed = s.vaults.contains { $0.id == vid }
                    s.vaults.removeAll { $0.id == vid }
                    s.records = s.records.filter { $0.value.vault_id != vid }
                    return (removed ? 200 : 404, "application/json", Data(#"{"deleted":true,"files":0}"#.utf8))
                }
                if method == "PATCH" {
                    guard let idx = s.vaults.firstIndex(where: { $0.id == vid }) else {
                        return (404, "application/json", Data(#"{"error":"not found"}"#.utf8))
                    }
                    let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                    var cur = s.vaults[idx]
                    if let name = obj["name"]?.stringValue { cur.name = name }
                    if let hidden = obj["hidden"]?.boolValue { cur.hidden = hidden }
                    let was = cur
                    if let pinVal = obj["pin"] {
                        if pinVal.isNull { cur.lock = .none; cur.pin = nil }
                        else { cur.lock = .pin; cur.pin = pinVal }
                    }
                    if let encVal = obj["encryption"] {
                        if encVal.isNull { cur.encryption = nil }
                        else { cur.lock = .pin; cur.encryption = encVal }
                    }
                    // As the server: encrypting turns the cloud features off, and they stay off once it stops unless
                    // the same change turns them on; encrypting or locking a space ends its timed AI session.
                    let stoppedEncrypting = was.isEncrypted && !cur.isEncrypted
                    if cur.isEncrypted {
                        cur.cloud_translate = false
                        cur.photo_ocr = false
                    } else {
                        if let ct = obj["cloud_translate"]?.boolValue { cur.cloud_translate = ct } else if stoppedEncrypting { cur.cloud_translate = false }
                        if let po = obj["photo_ocr"]?.boolValue { cur.photo_ocr = po } else if stoppedEncrypting { cur.photo_ocr = false }
                        if let chatVal = obj["chat"] {
                            if chatVal.isNull {
                                cur.chat = nil
                            } else if let data = try? JSONEncoder().encode(chatVal),
                                      let decodedChat = try? JSONDecoder().decode(Vault.ChatSettings.self, from: data) {
                                cur.chat = decodedChat
                            }
                        }
                    }
                    if cur.isEncrypted || (!was.isPrivate && cur.isPrivate) {
                        cur.ai_temp_access = nil
                        cur.ai_access_until = nil
                    }
                    s.vaults[idx] = cur
                    return encodeJSON(cur)
                }
            }

            if path == "/api/fetch-image" && method == "POST" {
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                if let url = obj["url"]?.stringValue { s.fetchImageCalls.append(url) }
                // Minimal 1x1 PNG
                let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")!
                return (200, "image/png", png)
            }
            if path == "/api/feeds/resolve-short-media" && method == "POST" {
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                let url = obj["url"]?.stringValue ?? ""
                let pwd = obj["password"]?.stringValue
                let cands = obj["candidatePasswords"]?.arrayValue?.compactMap(\.stringValue)
                s.shortMediaCalls.append((url, pwd, cands))
                if let preset = s.shortMediaByUrl[url] {
                    return encodeJSON(preset)
                }
                if pwd == "1221" || (cands?.contains("1221") == true) {
                    return encodeJSON(ShortMediaResolveResponse(
                        status: "ok", url: url, host: "lurl.cc",
                        images: ["https://cdn.example.com/unlocked.jpg"], videos: nil, poster: nil, mediaKind: "image",
                        title: "Unlocked photo", description: nil, uploadDate: "2026-12-21", fileSize: "1.2 MB",
                        expiresText: nil, passwordProtected: true, unlockedWith: "1221", triedPasswords: nil,
                        wrongPassword: nil, reason: nil, message: nil
                    ))
                }
                return encodeJSON(ShortMediaResolveResponse(
                    status: "password_required", url: url, host: "lurl.cc",
                    images: nil, videos: nil, poster: nil, mediaKind: nil,
                    title: nil, description: nil, uploadDate: nil, fileSize: nil,
                    expiresText: nil, passwordProtected: true, unlockedWith: nil, triedPasswords: cands,
                    wrongPassword: pwd != nil, reason: nil, message: nil
                ))
            }
            if path == "/api/feeds/dcard/comments/summarize" && method == "POST" {
                return encodeJSON(PttCommentsSummaryResponse(
                    summary: "多數卡友認同面試準備方向。",
                    highlights: ["B2 建議補強系統設計"],
                    contrarian: "部分人提醒注意團隊文化",
                    commentCount: 12,
                    cached: false,
                    usage: FeedAiUsage(used: 1, limit: 100, remaining: 99, resetsAt: "2026-12-22T00:00:00Z")
                ))
            }
            if path == "/api/feeds/digest" && method == "GET" {
                s.feedDigestCalls += 1
                s.feedDigestPrivate.append(queryParam("private", in: query))
                return encodeJSON(FeedDigestStateResponse(
                    enrichments: s.feedEnrichments,
                    profile: s.feedTasteProfile,
                    votes: s.feedVotes,
                    saved: s.feedSaved,
                    unenrichedCount: 0,
                    usage: FeedAiUsage(used: 2, limit: 100, remaining: 98, resetsAt: "2026-12-22T00:00:00Z"),
                    aiAvailable: true,
                    configuredSources: s.feedConfiguredSources.isEmpty ? nil : s.feedConfiguredSources,
                    passes: s.feedPasses
                ))
            }
            if path == "/api/feeds/digest/enrich" && method == "POST" {
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                let cardIds = obj["cardIds"]?.arrayValue?.compactMap(\.stringValue) ?? []
                let vaultId = obj["vaultId"]?.stringValue ?? "v-feed"
                let lang = obj["lang"]?.stringValue
                let force = obj["force"]?.boolValue == true
                s.feedEnrichCalls.append((cardIds: cardIds, lang: lang, force: force))
                let effectiveLang = lang ?? (s.feedTasteProfile.lang.isEmpty ? "en" : s.feedTasteProfile.lang)
                let items = cardIds.map { cid in
                    FeedCardAi(
                        cardId: cid,
                        vaultId: vaultId,
                        lang: effectiveLang,
                        labels: ["Tech", "Taiwan"],
                        summary: force ? "Fresh summary for \(cid) (\(effectiveLang))" : "Cached summary for \(cid) (\(effectiveLang))",
                        detailSummary: "• Point 1 for \(cid)\n• Point 2 (\(effectiveLang))",
                        clusterKey: "c-\(cid)",
                        clusterTitle: "Cluster",
                        kind: "news",
                        quality: 4,
                        entities: [],
                        updatedAt: 100
                    )
                }
                return encodeJSON(EnrichFeedDigestResponse(
                    enriched: items,
                    cacheHits: force ? 0 : items.count,
                    freshCount: force ? items.count : 0,
                    remainingUnenriched: 0,
                    usage: FeedAiUsage(used: force ? 3 : 2, limit: 100, remaining: force ? 97 : 98, resetsAt: "2026-12-22T00:00:00Z")
                ))
            }
            if path == "/api/feeds/taste" && method == "PUT" {
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                if let lang = obj["lang"]?.stringValue { s.feedTasteProfile.lang = lang }
                if let prompt = obj["interestPrompt"]?.stringValue { s.feedTasteProfile.interestPrompt = prompt }
                if let serVal = obj["serendipity"] {
                    switch serVal {
                    case .double(let d): s.feedTasteProfile.serendipity = d
                    case .int(let i): s.feedTasteProfile.serendipity = Double(i)
                    default: break
                    }
                }
                if let ad = obj["autoDigest"]?.boolValue { s.feedTasteProfile.autoDigest = ad }
                if let ads = obj["autoDigestSources"]?.arrayValue {
                    s.feedTasteProfile.autoDigestSources = ads.compactMap(\.stringValue)
                }
                if let asp = obj["autoSummarizePosts"]?.boolValue { s.feedTasteProfile.autoSummarizePosts = asp }
                if let asps = obj["autoSummarizePostSources"]?.arrayValue {
                    s.feedTasteProfile.autoSummarizePostSources = asps.compactMap(\.stringValue)
                }
                if let asc = obj["autoSummarizeComments"]?.boolValue { s.feedTasteProfile.autoSummarizeComments = asc }
                if let ascs = obj["autoSummarizeSources"]?.arrayValue {
                    s.feedTasteProfile.autoSummarizeSources = ascs.compactMap(\.stringValue)
                }
                if let mh = obj["morningBriefingHour"] {
                    s.feedTasteProfile.morningBriefingHour = mh.isNull ? nil : mh.intValue.map(Int.init)
                }
                if let sw = obj["sourceWeights"]?.objectValue {
                    var dict: [String: Double] = [:]
                    for (k, v) in sw {
                        switch v {
                        case .double(let d): dict[k] = d
                        case .int(let i): dict[k] = Double(i)
                        default: break
                        }
                    }
                    s.feedTasteProfile.sourceWeights = dict
                }
                return encodeJSON(SaveFeedTasteResponse(profile: s.feedTasteProfile))
            }
            if path == "/api/feeds/feedback" && method == "POST" {
                if s.failNextFeedFeedback {
                    s.failNextFeedFeedback = false
                    return (500, "application/json", Data(#"{"error":"temporary failure"}"#.utf8))
                }
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                let cid = obj["cardId"]?.stringValue ?? ""
                let sig = obj["signal"]?.stringValue ?? ""
                if sig == "save" {
                    if !cid.isEmpty { s.feedSaved[cid] = s.feedSaved[cid] ?? Int64(Date().timeIntervalSince1970 * 1000) }
                } else if sig == "unsave" {
                    if !cid.isEmpty { s.feedSaved.removeValue(forKey: cid) }
                } else if sig == "vote_up" {
                    if !cid.isEmpty { s.feedVotes[cid] = 1 }
                } else if sig == "vote_down" {
                    if !cid.isEmpty { s.feedVotes[cid] = -1 }
                } else if sig == "vote_clear" {
                    if !cid.isEmpty { s.feedVotes.removeValue(forKey: cid) }
                }
                let vote = s.feedVotes[cid] ?? 0
                let saved = (s.feedSaved[cid] ?? 0) > 0
                return encodeJSON(FeedFeedbackResponse(profile: s.feedTasteProfile, vote: vote, saved: saved))
            }
            if path == "/api/feeds/feedback/batch" && method == "POST" {
                struct BatchBody: Decodable { let events: [FeedFeedbackEvent] }
                let parsed = try? JSONDecoder().decode(BatchBody.self, from: body)
                let events = parsed?.events ?? []
                s.feedBatchEvents.append(events)
                return encodeJSON(FeedFeedbackBatchResponse(profile: s.feedTasteProfile, processed: events.count))
            }
            if path == "/api/feeds/ask" && method == "POST" {
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                let q = obj["question"]?.stringValue ?? ""
                let vid = obj["vaultId"]?.stringValue
                let lang = obj["lang"]?.stringValue
                s.feedAskCalls.append((q, vid, lang))
                return encodeJSON(FeedAskResponse(
                    answer: "Synthesized answer for \(q) (\(lang ?? "auto"))",
                    citations: [FeedAskCitation(cardId: "card-ask-1", note: "Key evidence")],
                    cardCount: 3,
                    usage: FeedAiUsage(used: 4, limit: 100, remaining: 96, resetsAt: "2026-12-25T00:00:00Z")
                ))
            }
            if path == "/api/feeds/briefing" && method == "POST" {
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                let wk = obj["windowKey"]?.stringValue ?? "7d"
                let vid = obj["vaultId"]?.stringValue
                let lang = obj["lang"]?.stringValue
                let force = obj["force"]?.boolValue == true
                s.feedBriefingCalls.append((wk, vid, lang, force))
                let briefing = FeedBriefing(
                    scopeKey: "[\"\(wk)\",\"\(vid ?? "all")\",\"all\",\"\(lang ?? "en")\"]",
                    windowKey: wk,
                    label: obj["label"]?.stringValue ?? "",
                    lang: lang ?? "en",
                    headline: "Top trends (\(wk))",
                    summary: "Briefing overview",
                    highlights: [FeedBriefingHighlight(title: "Highlight A", summary: "Details", cardIds: ["card-ask-1"], labels: ["Tech"])],
                    contrarian: "Counterpoint note",
                    cardCount: 5,
                    generatedAt: 1_760_000_000_000,
                    cached: !force
                )
                return encodeJSON(FeedBriefingResponse(
                    briefing: briefing,
                    usage: FeedAiUsage(used: 5, limit: 100, remaining: 95, resetsAt: "2026-12-25T00:00:00Z")
                ))
            }
            if path == "/api/chat-folders" && method == "PUT" {
                struct FoldersBody: Codable { let folders: [ChatFolder] }
                if let req = try? JSONDecoder().decode(FoldersBody.self, from: body) {
                    s.chatFolders = req.folders
                    return encodeJSON(FoldersBody(folders: s.chatFolders))
                }
                return (400, "application/json", Data(#"{"error":"bad folders"}"#.utf8))
            }

            if path.hasPrefix("/api/attachments/") {
                let aid = String(path.dropFirst("/api/attachments/".count))
                if method == "PUT" {
                    s.attachments[aid] = body
                    return (200, "application/json", Data(#"{"ok":true}"#.utf8))
                }
                if method == "GET" {
                    if let blob = s.attachments[aid] { return (200, "application/octet-stream", blob) }
                    return (404, "application/json", Data(#"{"error":"not found"}"#.utf8))
                }
            }

            if path == "/api/feeds/reads" {
                if method == "PUT" {
                    struct PutBody: Decodable { let reads: [FeedReadChange]; let now: Int64 }
                    guard let parsed = try? JSONDecoder().decode(PutBody.self, from: body) else {
                        return (400, "application/json", Data(#"{"error":"bad reads"}"#.utf8))
                    }
                    for read in parsed.reads where read.at > s.feedReads[read.cardId]?.at ?? 0 { s.feedReads[read.cardId] = read }
                    return (200, "application/json", Data(#"{"ok":true}"#.utf8))
                }
                struct Resp: Encodable { let reads: [FeedReadChange]; let at: Int64 }
                return encodeJSON(Resp(reads: Array(s.feedReads.values), at: Int64(Date().timeIntervalSince1970 * 1000)))
            }

            if path == "/api/drafts" {
                if method == "GET" {
                    let since = queryParam("since", in: query).flatMap(Int64.init) ?? 0
                    let items = s.drafts.values.filter { $0.at >= since }
                    struct Resp: Encodable { let drafts: [ServerAPI.ServerDraft]; let at: Int64 }
                    return encodeJSON(Resp(drafts: Array(items), at: s.draftClock))
                }
                if method == "PUT" {
                    struct PutBody: Decodable { let drafts: [ServerAPI.DraftChange] }
                    if let parsed = try? JSONDecoder().decode(PutBody.self, from: body) {
                        for d in parsed.drafts {
                            s.draftClock += 1
                            let key = "\(d.kind):\(d.key)"
                            s.drafts[key] = ServerAPI.ServerDraft(
                                kind: d.kind,
                                key: d.key,
                                value: d.value.isNull ? nil : d.value,
                                at: s.draftClock
                            )
                        }
                    }
                    return (200, "application/json", Data(#"{"ok":true}"#.utf8))
                }
                return (200, "application/json", Data(#"{"ok":true}"#.utf8))
            }
            if path.hasPrefix("/api/photo-places") { return (200, "application/json", Data(#"{"places":[]}"#.utf8)) }
            if path.hasPrefix("/api/photo-vision") { return (200, "application/json", Data(#"{"rows":[],"deleted":[]}"#.utf8)) }
            if path == "/api/reports/summary" { return (200, "application/json", Data(#"{"unread":0}"#.utf8)) }
            if path == "/api/reports" { return (200, "application/json", Data(#"{"reports":[]}"#.utf8)) }
            if path == "/api/versions" { return (200, "application/json", Data(#"{"versions":[],"total":0}"#.utf8)) }
            if path == "/api/ai/activity" {
                let app = queryParam("app", in: query)
                let limit = queryParam("limit", in: query).flatMap(Int.init)
                var items = s.aiActivityResponse.items
                if let app, !app.isEmpty { items = items.filter { $0.via == app } }
                if let limit { items = Array(items.prefix(max(0, limit))) }
                return encodeJSON(AiActivityResponse(items: items, counts_7d: s.aiActivityResponse.counts_7d))
            }
            if path == "/api/ai/apps" { return (200, "application/json", Data(#"{"apps":[],"default_access":"off","settings":false}"#.utf8)) }
            if path == "/api/drive/storage" { return (200, "application/json", Data(#"{"configured":false,"connected":false}"#.utf8)) }
            if path.hasPrefix("/api/join/") {
                let token = String(path.dropFirst("/api/join/".count))
                if method == "GET" {
                    if let prev = s.joinPreviewsByToken[token] {
                        return encodeJSON(prev)
                    }
                    return (404, "application/json", Data(#"{"error":"Invite link not found"}"#.utf8))
                }
                if method == "POST" {
                    let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                    let anon = obj["anonymous"]?.boolValue == true
                    let alias = obj["alias"]?.stringValue
                    s.joinedAliasByToken[token] = (anon, alias)
                    let prev = s.joinPreviewsByToken[token]
                    let newVaultId = "v-joined-\(token)"
                    let v = Self.makeVault(
                        id: newVaultId,
                        name: prev?.vaultName ?? "Joined Space",
                        ownerId: "acct-sam",
                        role: prev?.role ?? .editor,
                        members: 2
                    )
                    var mutV = v
                    if anon, let alias {
                        mutV.my_alias = alias
                        mutV.my_alias_id = "anon:\(token)"
                    }
                    if !s.vaults.contains(where: { $0.id == newVaultId }) {
                        s.vaults.append(mutV)
                    }
                    return encodeJSON(JoinInviteResult(
                        vaultId: newVaultId,
                        vaultName: mutV.name,
                        role: prev?.role ?? .editor,
                        alreadyMember: false,
                        anonymous: anon ? true : nil,
                        alias: anon ? alias : nil,
                        aliasId: anon ? "anon:\(token)" : nil,
                        encrypted: false,
                        membersNeedPin: false
                    ))
                }
            }
            if path == "/api/account/privacy" {
                if method == "PUT" {
                    let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                    if let so = obj["shareOnline"]?.boolValue { s.privacy.shareOnline = so }
                    if let sr = obj["shareRead"]?.boolValue { s.privacy.shareRead = sr }
                }
                return encodeJSON(s.privacy)
            }
            if path == "/api/account/avatar" && method == "PUT" {
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                if let av = obj["avatar"] {
                    s.privacy.avatar = av.isNull ? nil : av.stringValue
                }
                return encodeJSON(s.privacy)
            }
            if path == "/api/presence/ping" && method == "POST" {
                return (200, "application/json", Data(#"{"ok":true}"#.utf8))
            }
            if path == "/api/presence/online" && method == "GET" {
                let ids = s.privacy.shareOnline ? s.onlineVaultIds : []
                return encodeJSON(OnlineSpacesResponse(onlineVaultIds: ids, shareOnline: s.privacy.shareOnline))
            }
            if path == "/api/calls/ice" && method == "GET" {
                struct Resp: Encodable { let iceServers: [IceServerEntry] }
                return encodeJSON(Resp(iceServers: [IceServerEntry(urls: ["stun:stun.cloudflare.com:3478"])]))
            }
            if path == "/api/calls/active" && method == "GET" {
                struct Resp: Encodable { let calls: [CallSession] }
                let active = s.callsById.values.filter { $0.state != .ended }.sorted { $0.createdAt > $1.createdAt }
                return encodeJSON(Resp(calls: active))
            }
            if path == "/api/calls" && method == "POST" {
                let obj = (try? JSONDecoder().decode(JSONValue.self, from: body))?.objectValue ?? [:]
                let vid = obj["vault_id"]?.stringValue ?? ""
                let kind: CallKind = obj["kind"]?.stringValue == "video" ? .video : .voice
                let peerId = obj["peer_id"]?.stringValue ?? "p-1"
                let invite = obj["invite"]?.boolValue == true
                let v = s.vaults.first { $0.id == vid }
                let callId = "call-\(UUID().uuidString.prefix(8).lowercased())"
                let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                let session = CallSession(
                    id: callId,
                    vaultId: vid,
                    vaultName: v?.name ?? "Space",
                    kind: kind,
                    mode: (v?.members ?? 1) > 2 ? .group : .direct,
                    createdBy: s.account.id,
                    creatorName: s.account.name,
                    creatorPicture: s.account.picture,
                    state: .ringing,
                    createdAt: nowMs,
                    inviteToken: invite ? "calltok_\(UUID().uuidString.prefix(8).lowercased())" : nil,
                    participants: [
                        CallParticipant(
                            userId: s.account.id,
                            peerId: peerId,
                            name: s.account.name,
                            picture: s.account.picture,
                            state: .joined,
                            muted: false,
                            video: kind == .video,
                            screen: false,
                            joinedAt: nowMs,
                            lastSeen: nowMs
                        ),
                    ]
                )
                s.callsById[callId] = session
                struct Resp: Encodable { let call: CallSession }
                return encodeJSON(Resp(call: session))
            }
            if path.hasPrefix("/api/calls/") {
                let rest = String(path.dropFirst("/api/calls/".count))
                let parts = rest.split(separator: "/").map(String.init)
                if let cid = parts.first, var call = s.callsById[cid] {
                    let sub = parts.count > 1 ? parts[1] : ""
                    if sub == "invite" && method == "POST" {
                        let tok = call.inviteToken ?? "calltok_\(UUID().uuidString.prefix(8).lowercased())"
                        call.inviteToken = tok
                        s.callsById[cid] = call
                        struct Resp: Encodable { let inviteToken: String; let call: CallSession }
                        return encodeJSON(Resp(inviteToken: tok, call: call))
                    }
                    if sub == "leave" && method == "POST" {
                        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                        call.state = .ended
                        call.endedAt = nowMs
                        call.endReason = call.answeredAt != nil ? .ended : .cancelled
                        s.callsById[cid] = call
                        struct Resp: Encodable { let call: CallSession }
                        return encodeJSON(Resp(call: call))
                    }
                    if sub == "decline" && method == "POST" {
                        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                        call.state = .ended
                        call.endedAt = nowMs
                        call.endReason = .declined
                        s.callsById[cid] = call
                        struct Resp: Encodable { let call: CallSession }
                        return encodeJSON(Resp(call: call))
                    }
                    if sub == "state" && method == "POST" {
                        return (200, "application/json", Data(#"{"ok":true}"#.utf8))
                    }
                    if sub == "signal" && method == "POST" {
                        return (200, "application/json", Data(#"{"id":1}"#.utf8))
                    }
                    if sub == "events" {
                        let stateJSON = String(data: (try? JSONEncoder().encode(call)) ?? Data("{}".utf8), encoding: .utf8) ?? "{}"
                        return (200, "text/event-stream", Data("event: state\ndata: \(stateJSON)\n\n".utf8))
                    }
                    struct Resp: Encodable { let call: CallSession }
                    return encodeJSON(Resp(call: call))
                }
            }
            if path.hasPrefix("/api/public/calls/") {
                let rest = String(path.dropFirst("/api/public/calls/".count))
                let parts = rest.split(separator: "/").map(String.init)
                if let tok = parts.first, let call = s.callsById.values.first(where: { $0.inviteToken == tok }) {
                    let pub = PublicCallSession(
                        id: call.id,
                        kind: call.kind,
                        mode: call.mode,
                        hostName: call.creatorName,
                        hostPicture: call.creatorPicture,
                        state: call.state,
                        createdAt: call.createdAt,
                        answeredAt: call.answeredAt,
                        endedAt: call.endedAt,
                        endReason: call.endReason,
                        participants: call.participants.map { p in
                            PublicCallParticipant(
                                peerId: p.peerId, name: p.name, picture: p.picture,
                                isGuest: p.isGuest == true, state: p.state,
                                muted: p.muted, video: p.video, screen: p.screen, joinedAt: p.joinedAt
                            )
                        }
                    )
                    if parts.count == 1 && method == "GET" {
                        struct Resp: Encodable { let call: PublicCallSession; let iceServers: [IceServerEntry] }
                        return encodeJSON(Resp(call: pub, iceServers: [IceServerEntry(urls: ["stun:stun.cloudflare.com:3478"])]))
                    }
                    struct Resp: Encodable { let call: PublicCallSession }
                    return encodeJSON(Resp(call: pub))
                }
            }
            if path == "/api/account/summary" {
                return (200, "application/json", Data(#"{"cards":\#(s.records.count),"vaults":\#(s.vaults.count)}"#.utf8))
            }
            if path == "/api/config" { return (200, "application/json", Data(#"{"googleClientId":""}"#.utf8)) }
            if path == "/api/auth/logout" { return (200, "application/json", Data(#"{"ok":true}"#.utf8)) }

            return (200, "application/json", Data("{}".utf8))
        }
    }

    private func encodeJSON<T: Encodable>(_ value: T, status: Int = 200) -> (Int, String, Data) {
        let data = (try? JSONEncoder().encode(value)) ?? Data("{}".utf8)
        return (status, "application/json", data)
    }

    private func queryParam(_ name: String, in query: String) -> String? {
        for pair in query.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1)
            if kv.count == 2, kv[0] == name { return String(kv[1]) }
        }
        return nil
    }
}

/// Shared lifecycle helpers for `NotesTests` running on iOS Simulator / macOS.
@MainActor
enum NotesTestEnv {
    static func startSignedIn(server: FakeNotesHttpServer, liveActive: Bool = false) async throws -> AppModel {
        let snap = server.snapshot()
        wipeAccountFiles(accountIds: [snap.account.id, snap.samAccount.id])

        let model = AppModel(site: server.baseURL)
        try await waitUntil { model.phase != .loading }
        model.setLiveActive(liveActive)

        let info = FakeNotesHttpServer.makeSessionInfo(user: snap.account, vaults: snap.vaults, token: "demo-token")
        await model.signedIn(info, token: "demo-token")
        model.setLiveActive(liveActive)
        try await waitUntil { model.loaded && model.sync?.state != .syncing }
        return model
    }

    static func tearDown(model: AppModel, server: FakeNotesHttpServer) async {
        let snap = server.snapshot()
        model.setLiveActive(false)
        model.lockAll()
        await model.sync?.settled()
        model.forgetAccount()
        model.people.forget(accountId: snap.account.id)
        model.people.forget(accountId: snap.samAccount.id)
        model.telegram.forget(accountId: snap.account.id)
        model.telegram.forget(accountId: snap.samAccount.id)
        Attachments.shared.forgetTempFiles()
        Keychain.clear(for: snap.account.id)
        Keychain.clear(for: snap.samAccount.id)
        wipeAccountFiles(accountIds: [snap.account.id, snap.samAccount.id])
        server.close()
    }

    static func wipeAccountFiles(accountIds: [String]) {
        let fm = FileManager.default
        for id in accountIds {
            Keychain.clear(for: id)
            let db = AppModel.database(for: id)
            for suffix in ["", "-wal", "-shm"] {
                try? fm.removeItem(atPath: db + suffix)
            }
            UserDefaults.standard.removeObject(forKey: "vaultSeen:\(id)")
            UserDefaults.standard.removeObject(forKey: "lastSpace:\(id)")
        }
        let idSet = Set(accountIds)
        if let raw = UserDefaults.standard.data(forKey: AppBuild.kept("accounts")),
           var existing = try? JSONDecoder().decode([Account].self, from: raw) {
            existing.removeAll { idSet.contains($0.id) }
            if existing.isEmpty {
                UserDefaults.standard.removeObject(forKey: AppBuild.kept("accounts"))
            } else if let updated = try? JSONEncoder().encode(existing) {
                UserDefaults.standard.set(updated, forKey: AppBuild.kept("accounts"))
            }
        }
        if let cur = UserDefaults.standard.string(forKey: AppBuild.kept("currentAccount")), idSet.contains(cur) {
            UserDefaults.standard.removeObject(forKey: AppBuild.kept("currentAccount"))
        }
    }

    static func waitUntil(timeoutSeconds: Double = 10, _ condition: @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while Date() < deadline {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTFail("Timed out waiting for condition after \(timeoutSeconds)s")
    }

    /// Generates a valid 32×32 solid PNG image in memory for photo/attachment tests.
    static func makeSamplePNG(width: Int = 32, height: Int = 32) -> Data {
        #if os(iOS)
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: width, height: height))
        let img = renderer.image { ctx in
            UIColor.systemTeal.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        }
        return img.pngData() ?? Data()
        #else
        let img = NSImage(size: NSSize(width: width, height: height))
        img.lockFocus()
        NSColor.systemTeal.setFill()
        NSRect(x: 0, y: 0, width: width, height: height).fill()
        img.unlockFocus()
        guard let tiff = img.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return Data() }
        return png
        #endif
    }
}
