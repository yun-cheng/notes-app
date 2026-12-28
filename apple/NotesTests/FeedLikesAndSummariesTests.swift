import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

/// What a like says, and comment summaries kept between the feed and a post's page.
@MainActor
final class FeedLikesAndSummariesTests: XCTestCase {
    private func summary(_ text: String, comments: Int = 3) throws -> PttCommentsSummaryResponse {
        let json = #"{"summary":"\#(text)","highlights":[],"contrarian":"","commentCount":\#(comments),"usage":{"used":1,"limit":100,"remaining":99,"resetsAt":""}}"#
        return try JSONDecoder().decode(PttCommentsSummaryResponse.self, from: Data(json.utf8))
    }

    func testTakingALikeBackIsSaidOutsideForYouOnly() async throws {
        let server = try FakeNotesHttpServer()
        let model = try await NotesTestEnv.startSignedIn(server: server)
        let likes = FeedInteractionsStore.shared
        likes.clear()
        var said: [String] = []
        func vote(_ next: Int, saysTakenBack: Bool) async throws {
            let id = model.accountId
            likes.setVote(accountId: id, cardId: "post-1", nextVote: next, saysTakenBack: saysTakenBack, api: model.api,
                          isCurrentAccount: { true }, onToast: { said.append($0) })
            XCTAssertEqual(likes.vote(accountId: id, cardId: "post-1"), next)
            try await NotesTestEnv.waitUntil { self.votes(server)["post-1"] ?? 0 == next }
            try await Task.sleep(for: .milliseconds(100))
        }
        try await vote(-1, saysTakenBack: false)
        try await vote(0, saysTakenBack: false)
        XCTAssertEqual(said, ["Dialed down similar topics & author"])
        try await vote(-1, saysTakenBack: true)
        try await vote(0, saysTakenBack: true)
        try await vote(1, saysTakenBack: true)
        try await vote(0, saysTakenBack: true)
        XCTAssertEqual(Array(said.dropFirst(2)), ["No longer shown less", "Liked · boosts similar topics & author", "Removed like"])
        likes.clear()
        await NotesTestEnv.tearDown(model: model, server: server)
    }

    private func votes(_ server: FakeNotesHttpServer) -> [String: Int] { server.snapshot().feedVotes }

    func testCommentSummariesAreKeptByAccountAndLanguageUntilLocked() throws {
        let kept = FeedCommentSummaries.shared
        defer { kept.clear() }
        kept.clear()
        let key = FeedCommentSummaries.langKey(space: "en", account: nil)
        kept.put(account: "u1", cardId: "c1", langKey: key, summary: try summary("One"))
        XCTAssertEqual(kept.summary(account: "u1", cardId: "c1", langKey: key)?.summary, "One")
        XCTAssertNil(kept.summary(account: "u2", cardId: "c1", langKey: key))
        XCTAssertNil(kept.summary(account: "u1", cardId: "c1", langKey: FeedCommentSummaries.langKey(space: nil, account: "en")))
        kept.put(account: "u1", cardId: "c2", langKey: key, summary: try summary("None", comments: 0))
        XCTAssertNil(kept.summary(account: "u1", cardId: "c2", langKey: key))
        kept.drop(cardId: "c1")
        XCTAssertNil(kept.summary(account: "u1", cardId: "c1", langKey: key))
        for n in 0..<70 { kept.put(account: "u1", cardId: "n\(n)", langKey: key, summary: try summary("S")) }
        XCTAssertNil(kept.summary(account: "u1", cardId: "n0", langKey: key))
        XCTAssertNotNil(kept.summary(account: "u1", cardId: "n69", langKey: key))
    }
}
