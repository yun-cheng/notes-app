import Foundation
import Testing
@testable import NotesKit

@Suite struct FeedPassesTests {
    private struct Vectors: Decodable {
        struct Case: Decodable {
            struct Penalty: Decodable { let delta: Int, text: String }
            let name: String, pass: FeedPass, feed: JSONValue, expected: Penalty?
        }
        let cases: [Case]
    }

    @Test func takesOffWhatTheWebDoes() throws {
        let cases = try SpecVectorsTests.loadVector("feed-passes.json", as: Vectors.self).cases
        #expect(!cases.isEmpty)
        for c in cases {
            let card = Card(id: "c", vaultId: "v", updatedAt: 0, deleted: false, seq: 1, payload: ["type": .string("note"), "feed": c.feed])
            #expect(c.pass.penalty(for: card.feed) == c.expected.map { FeedRankReason(text: $0.text, delta: $0.delta) }, "\(c.name)")
        }
    }

    // MARK: - What's kept

    private let now: Int64 = 1_800_000_000_000

    @Test func countsUpToThreeWithTheLatestComments() {
        var book = FeedPassBook()
        for comments in [1, 2, 3, 4, 5] { book.note("a", comments: comments, space: "v", nowMs: now) }
        #expect(book.passes == ["a": FeedPass(times: 3, comments: 5)])
        book.forget("a")
        #expect(book.passes.isEmpty)
    }

    @Test func takesTheServersCounts() {
        var book = FeedPassBook()
        book.note("dropped", comments: nil, space: "v", nowMs: now - 61_000)
        book.note("unsent", comments: nil, space: "v", nowMs: now - 59_000)
        book.note("other", comments: nil, space: "w", nowMs: now - 61_000)
        book.note("more", comments: 9, space: "v", nowMs: now - 59_000)
        book.note("more", comments: 9, space: "v", nowMs: now - 59_000)
        book.take(
            ["more": FeedPass(times: 1, comments: 4), "new": FeedPass(times: 2, comments: 7), "elsewhere": FeedPass(times: 1), "gone": FeedPass(times: 1)],
            spaces: ["v"], nowMs: now, spaceOf: { ["more": "v", "new": "v", "elsewhere": "w"][$0] }
        )
        #expect(book.passes == [
            "unsent": FeedPass(times: 1), "other": FeedPass(times: 1), "more": FeedPass(times: 2, comments: 9), "new": FeedPass(times: 2, comments: 7),
        ])
    }

    @Test func writesOnlyOpenSpacesPostsToTheDevice() throws {
        var book = FeedPassBook()
        book.note("private", comments: 3, space: "pin", nowMs: now)
        #expect(book.encoded(openSpaces: ["open"]) == nil)
        for i in 0..<700 { book.note("p\(i)", comments: i, space: "open", nowMs: now) }
        let stored = try #require(book.encoded(openSpaces: ["open"]))
        #expect(!String(decoding: stored, as: UTF8.self).contains("private"))
        let back = FeedPassBook(stored: stored).passes
        #expect(back.count == 600)
        #expect(back["p99"] == nil)
        #expect(back["p699"] == FeedPass(times: 1, comments: 699))
        #expect(FeedPassBook(stored: Data("nonsense".utf8)).passes.isEmpty)
    }

    // MARK: - What's scrolled past

    private let rows: [String: FeedPassTracker.Span] = ["a": 0...300, "b": 300...600, "tall": 600...3000]

    /// A 700 tall screen, `down` from the top.
    private func at(_ down: Double) -> FeedPassTracker.Span { down...(down + 700) }

    @Test func passesWhatWasSeenAndIsGonePastTheTop() {
        var t = FeedPassTracker()
        #expect(t.step(rows: rows, screen: at(0), nowMs: 0).isEmpty)
        // Still partly there.
        #expect(t.step(rows: rows, screen: at(299), nowMs: 5_000).isEmpty)
        #expect(t.step(rows: rows, screen: at(300), nowMs: 5_100) == ["a"])
        #expect(t.step(rows: rows, screen: at(0), nowMs: 9_000).isEmpty)
    }

    @Test func aGlanceOrScrollingUpIsNotAPass() {
        var t = FeedPassTracker()
        _ = t.step(rows: rows, screen: at(0), nowMs: 0)
        #expect(t.step(rows: rows, screen: at(700), nowMs: 1_499).isEmpty)
        var up = FeedPassTracker()
        _ = up.step(rows: rows, screen: at(600), nowMs: 0)
        #expect(up.step(rows: rows, screen: -700...0, nowMs: 5_000).isEmpty)
    }

    @Test func aTallPostIsSeenOnceItTakesUpHalfTheScreen() {
        var t = FeedPassTracker()
        _ = t.step(rows: rows, screen: at(0), nowMs: 0)
        _ = t.step(rows: rows, screen: at(300), nowMs: 100)
        #expect(Set(t.step(rows: rows, screen: at(3000), nowMs: 2_000)) == ["tall", "b"])
    }

    @Test func rowsTheListLetGoOfCountByWhereTheyWere() {
        var t = FeedPassTracker()
        _ = t.step(rows: rows, screen: at(0), nowMs: 0)
        #expect(Set(t.step(rows: [:], screen: at(5000), nowMs: 2_000)) == ["a", "b"])
    }

    @Test func rowsThatCameWithoutAScrollCountFromTheLastOne() {
        var t = FeedPassTracker()
        _ = t.step(rows: [:], screen: at(0), nowMs: 0)
        #expect(Set(t.step(rows: rows, screen: at(600), nowMs: 4_000)) == ["a", "b"])
    }

    @Test func beginsAgainWhenTheListChanges() {
        var t = FeedPassTracker()
        _ = t.step(rows: rows, screen: at(0), nowMs: 0)
        t.reset(nowMs: 4_000)
        #expect(t.step(rows: rows, screen: at(600), nowMs: 4_100).isEmpty)
        t.reset(nowMs: 5_000)
        #expect(t.step(rows: rows, screen: at(3000), nowMs: 7_000) == ["tall"])
    }
}
