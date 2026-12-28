import Darwin
import Foundation
import NotesKit
import Synchronization

/// Self-contained loopback HTTP/1.1 test server run inside the `NotesUITests` runner process so the compiled
/// `Notes Dev.app` launched with `-server http://127.0.0.1:<port>` exercises real sign-in, SQLite, Keychain, and sync.
final class UITestLoopbackServer: Sendable {
    struct State: Sendable {
        var accountId: String
        var accountEmail: String
        var accountName: String
        var vaultsJSON: [JSONValue]
        var records: [String: CardRecord] = [:]
        var seq: Int64 = 0
        var closed = false
    }

    private let state: Mutex<State>
    private let listenFD: Int32
    let port: UInt16
    var baseURL: String { "http://127.0.0.1:\(port)" }

    init(accountId: String = "u-uitest-\(UUID().uuidString.prefix(8).lowercased())") throws {
        let initialVaults: [JSONValue] = [
            Self.vaultJSON(id: Vault.quickNotesId(of: accountId), name: "Quick notes", ownerId: accountId),
            Self.vaultJSON(id: "vault-\(accountId)", name: "Personal", ownerId: accountId),
        ]
        self.state = Mutex(State(
            accountId: accountId,
            accountEmail: "\(accountId)@example.com",
            accountName: "UI Test User",
            vaultsJSON: initialVaults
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

    deinit { close() }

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

    func withState<T: Sendable>(_ body: (inout State) -> T) -> T { state.withLock { body(&$0) } }
    func snapshot() -> State { state.withLock { $0 } }

    static func vaultJSON(
        id: String,
        name: String,
        ownerId: String,
        lock: String = "none",
        pin: JSONValue? = nil,
        createdAt: Int64 = 1_000
    ) -> JSONValue {
        var obj: [String: JSONValue] = [
            "id": .string(id),
            "name": .string(name),
            "owner_id": .string(ownerId),
            "lock": .string(lock),
            "ai_access": .string("off"),
            "created_at": .int(createdAt),
            "hidden": .bool(false),
            "role": .string("owner"),
            "members": .int(1),
        ]
        if let pin { obj["pin"] = pin }
        return .object(obj)
    }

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
        let (status, contentType, body) = route(method: req.method, target: req.target, body: req.body)
        let header = "HTTP/1.1 \(status) OK\r\nContent-Type: \(contentType)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        var response = Data(header.utf8)
        response.append(body)
        writeAll(fd, response)
    }

    private func readRequest(_ fd: Int32) -> (method: String, target: String, body: Data)? {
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

        var contentLength = 0
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                if key == "content-length" {
                    contentLength = Int(line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)) ?? 0
                }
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
        return (String(parts[0]), String(parts[1]), body)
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

    private func route(method: String, target: String, body: Data) -> (Int, String, Data) {
        let parts = target.split(separator: "?", maxSplits: 1)
        let path = String(parts[0])
        let query = parts.count > 1 ? String(parts[1]) : ""

        return state.withLock { s in
            let userObj: JSONValue = [
                "id": .string(s.accountId),
                "email": .string(s.accountEmail),
                "name": .string(s.accountName),
            ]
            if path == "/api/demo-session/app" && method == "POST" {
                let payload: JSONValue = ["user": userObj, "vaults": .array(s.vaultsJSON), "token": "uitest-token"]
                return encodeJSON(payload)
            }
            if path == "/api/me" {
                let payload: JSONValue = ["user": userObj, "vaults": .array(s.vaultsJSON)]
                return encodeJSON(payload)
            }
            if path == "/api/shared" {
                return (200, "application/json", Data(#"{"cards":[],"vaults":[],"comments":[],"folders":[]}"#.utf8))
            }
            if path == "/api/sync/events" {
                return (200, "text/event-stream", Data(": ok\n\n".utf8))
            }
            if path == "/api/sync/pull" {
                let since = queryParam("since", in: query).flatMap(Int64.init) ?? 0
                let pulled = s.records.values.filter { $0.seq > since }.sorted { $0.seq < $1.seq }
                return encodeJSON(PullResponse(records: pulled, gone: [], next: s.seq, more: false))
            }
            if path == "/api/sync/push" && method == "POST" {
                struct PushBody: Decodable { let records: [CardRecord] }
                guard let req = try? JSONDecoder().decode(PushBody.self, from: body) else {
                    return (400, "application/json", Data(#"{"error":"bad json"}"#.utf8))
                }
                var results: [JSONValue] = []
                for rec in req.records {
                    s.seq += 1
                    let stored = CardRecord(id: rec.id, vault_id: rec.vault_id, updated_at: rec.updated_at, deleted: rec.deleted, seq: s.seq, payload: rec.payload)
                    s.records[rec.id] = stored
                    results.append(["id": .string(rec.id), "status": "ok", "seq": .int(s.seq)])
                }
                return encodeJSON(JSONValue.object(["results": .array(results)]))
            }
            if path.hasPrefix("/api/vaults/") && path.hasSuffix("/events") {
                return (200, "application/json", Data(#"{"events":[]}"#.utf8))
            }
            if path == "/api/feeds/reads" { return (200, "application/json", Data(#"{"reads":[],"at":1}"#.utf8)) }
            if path == "/api/drafts" {
                return (200, "application/json", Data(#"{"drafts":[],"at":1}"#.utf8))
            }
            if path.hasPrefix("/api/photo-places") { return (200, "application/json", Data(#"{"places":[]}"#.utf8)) }
            if path.hasPrefix("/api/photo-vision") { return (200, "application/json", Data(#"{"rows":[],"deleted":[]}"#.utf8)) }
            if path == "/api/reports/summary" { return (200, "application/json", Data(#"{"unread":0}"#.utf8)) }
            if path == "/api/config" { return (200, "application/json", Data(#"{"googleClientId":""}"#.utf8)) }
            return (200, "application/json", Data("{}".utf8))
        }
    }

    private func encodeJSON<T: Encodable>(_ value: T) -> (Int, String, Data) {
        let data = (try? JSONEncoder().encode(value)) ?? Data("{}".utf8)
        return (200, "application/json", data)
    }

    private func queryParam(_ name: String, in query: String) -> String? {
        for pair in query.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1)
            if kv.count == 2, kv[0] == name { return String(kv[1]) }
        }
        return nil
    }
}
