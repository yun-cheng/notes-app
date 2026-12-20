import Foundation
import Testing

@testable import NotesKit

@Suite struct ReportsTests {
    let id = "0f8fad5b-d9cb-469f-a165-70867728950e"
    func report(_ name: String) -> NewReport { NewReport(client_id: "report-\(name)", kind: .bug, body: "Hm", details: nil, platform: "Mac", version: "1", shots: []) }

    @Test func trailHoldsTheLatestEachOnce() {
        let trail = Trail()
        func at(_ s: Double) -> Date { Date(timeIntervalSince1970: s) }
        trail.note("page", "a", at: at(1))
        trail.note("page", "a", at: at(2))
        for what in ["PUT /x", "PUT /y", "PUT /x"] { trail.note("request", what, at: at(2.5)) }
        #expect(trail.steps(at: at(5)).map(\.what) == ["a", "PUT /y", "PUT /x"])
        for i in 0..<80 { trail.note("page", "p\(i)", at: at(3)) }
        #expect(trail.steps(at: at(5)).count == 60)
        #expect(trail.steps(at: at(5)).last == TrailStep(ago: 2, kind: "page", what: "p79"))
    }

    @Test func trailNamesNothingPrivate() {
        #expect(Trail.plainRequest("/cards/\(id)/comments?q=secret") == "/cards/0f8fad5b…/comments")
        #expect(Trail.plainFilter(StreamFilter(sort: .newest, type: .todo, vaultId: id)) == "space 0f8fad5b…, type todo, sort newest")
        #expect(Trail.plainWords("Mail ann@example.com at https://x.test/a?b=c, \(id)") == "Mail …@… at https://x.test/a?… 0f8fad5b…")
        #expect(throws: (any Error).self) { try JSONDecoder().decode(NewReport.self, from: Data(#"{"client_id": "my secret"}"#.utf8)) }
        #expect(!Trail.plainError(CocoaError(.fileNoSuchFile, userInfo: [NSFilePathErrorKey: "/x/\"my secret\""])).contains("secret"))
    }

    @Test func detailsReadAsTheWebsDo() {
        let d = ReportDetails(facts: ["App": ["version": .string("1"), "dark": .bool(true)]], trail: [TrailStep(ago: 5400, kind: "page", what: "a"), TrailStep(ago: 90, kind: "error", what: "b\nc"), TrailStep(ago: 3, kind: "page", what: "d")])
        #expect(d.text == "App\n  dark: true\n  version: 1\n\nWhat happened before\n  1.5h before, page: a\n  2m before, error: b\n    c\n  3s before, page: d")
    }

    @Test func waitsWithoutAConnection() async throws {
        let waiting = ReportsWaiting(URL.temporaryDirectory.appending(path: UUID().uuidString))
        #expect(try await Reports.sendOrKeep(report("one"), waiting) { _ in throw APIError.offline } == false)
        #expect(try await Reports.sendOrKeep(report("two"), waiting) { _ in throw ReportRefused(status: 503) } == false)
        await #expect(throws: ReportRefused.self) { try await Reports.sendOrKeep(report("three"), waiting) { _ in throw ReportRefused(status: 400, words: "No") } }
        #expect(await Reports.sendWaiting(waiting) { _ in throw ReportRefused(status: 429) } == 0)
        #expect(waiting.files.count == 2)
        // One turned down for good doesn't hold up the other.
        #expect(await Reports.sendWaiting(waiting) { if $0.client_id == "report-one" { throw ReportRefused(status: 400) } } == 1)
        #expect(waiting.files.isEmpty)
        waiting.forget()
    }

    @Test func readsAReport() throws {
        let r = try JSONDecoder().decode(Report.self, from: Data(#"{"id":3,"kind":"idea","body":"B","status":"open","created_at":1,"updated_at":2,"from":{"name":"A","email":"a@b.c"},"details":{"facts":{"App":{"n":1}},"trail":[]},"messages":[{"id":1,"author":"owner","app":null,"body":"Hi","created_at":2,"shots":[]}]}"#.utf8))
        #expect(r.statusLabel == "Received")
        #expect(r.details?.text == "App\n  n: 1")
        #expect(r.messages?.first?.body == "Hi")
    }

    @Test func preservesQueueOnCancellationRejects4xxAndSanitizesPathsAndTrail() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        let waiting = ReportsWaiting(folder)
        defer { waiting.forget() }

        // 4xx APIError is NOT transient (must throw, not queue).
        await #expect(throws: APIError.self) {
            _ = try await Reports.sendOrKeep(report("bad-4xx"), waiting) { _ in throw APIError.status(400) }
        }
        // 5xx APIError IS transient (queued).
        #expect(try await Reports.sendOrKeep(report("srv-5xx"), waiting) { _ in throw APIError.status(503) } == false)
        // Path traversal client_id stays inside waiting folder.
        let traversal = NewReport(client_id: "../../escape", kind: .bug, body: "Hm", details: nil, platform: "Mac", version: "1", shots: [])
        #expect(try await Reports.sendOrKeep(traversal, waiting) { _ in throw APIError.offline } == false)
        #expect(waiting.files.count == 2)
        for f in waiting.files {
            #expect(f.deletingLastPathComponent().standardizedFileURL == folder.standardizedFileURL)
        }
        // CancellationError stops sendWaiting without deleting queued files.
        #expect(await Reports.sendWaiting(waiting) { _ in throw CancellationError() } == 0)
        #expect(waiting.files.count == 2)

        // Trail.plainRequest strips #fragment, /vaults/hidden, invite/public tokens, and %40 emails.
        #expect(Trail.plainRequest("/vaults/hidden#top") == "/vaults")
        #expect(!Trail.plainRequest("/folder-invites/mySecretTok?x=1#frag").contains("mySecretTok"))
        #expect(!Trail.plainRequest("/public/calls/secretRoom#frag").contains("secretRoom"))
        #expect(!Trail.plainRequest("/telegram/links/tgSecret").contains("tgSecret"))
        #expect(!Trail.plainRequest("/users/ann%40secret.com").contains("ann"))

        // Trail.plainWords handles apostrophe-safe quotes, Bearer, JWT, and %40 emails.
        let w = Trail.plainWords(#"Couldn't read "Secret Title" Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig ann%40secret.com"#)
        #expect(!w.contains("Secret Title"))
        #expect(!w.contains("eyJhbGci"))
        #expect(!w.contains("ann"))

        // Trail.clear() wipes in-memory steps cleanly.
        let trail = Trail()
        trail.note("page", "Journal")
        #expect(trail.steps().count == 1)
        trail.clear()
        #expect(trail.steps().isEmpty)
    }
}
