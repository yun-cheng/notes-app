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
}
