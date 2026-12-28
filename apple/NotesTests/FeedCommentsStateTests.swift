import NotesKit
@testable import Notes
import XCTest

@MainActor
final class FeedCommentsStateTests: XCTestCase {
    private func response(_ url: String) throws -> PttCommentsResponse {
        let json = #"{"board":"Soft_Job","articleId":"a","url":"\#(url)","author":"a","authorId":"a","title":"t","publishedAt":1,"pushCount":1,"booCount":0,"arrowCount":0,"netScore":1,"pushLabel":"1","comments":[],"fetchedAt":1,"cached":false}"#
        return try JSONDecoder().decode(PttCommentsResponse.self, from: Data(json.utf8))
    }

    func testKeptCommentsAreFreshForThreeMinutesAndOneAccountOnly() throws {
        let kept = FeedPttComments()
        kept.put(account: "u1", cardId: "c1", data: try response("one"), now: 1000)
        XCTAssertNil(kept.comments(account: "u2", cardId: "c1"))
        let hit = try XCTUnwrap(kept.comments(account: "u1", cardId: "c1"))
        XCTAssertTrue(hit.isFresh(now: 1000 + FeedPttComments.freshMs - 1))
        XCTAssertFalse(hit.isFresh(now: 1000 + FeedPttComments.freshMs))
        kept.clear()
        XCTAssertNil(kept.comments(account: "u1", cardId: "c1"))
    }

    func testOnlyTheMostRecentlyReadStay() throws {
        let kept = FeedPttComments()
        for i in 0 ..< FeedPttComments.maxKept { kept.put(account: "u1", cardId: "c\(i)", data: try response("\(i)")) }
        _ = kept.comments(account: "u1", cardId: "c0")
        kept.put(account: "u1", cardId: "new", data: try response("new"))
        XCTAssertNotNil(kept.comments(account: "u1", cardId: "c0"))
        XCTAssertNil(kept.comments(account: "u1", cardId: "c1"))
    }

    func testAPersonIsHighlightedAndForgottenOnceBlocked() {
        let view = CommentsPicked()
        func alice(blocked: Bool = false) -> CommentPerson { view.person("Alice", key: "alice", blocked: blocked, canBlock: true) { _ in } }
        alice().highlight()
        XCTAssertTrue(alice().highlighted)
        XCTAssertFalse(alice(blocked: true).highlighted)
        alice().showOnly()
        view.togglePeek("3")
        view.forget({ $0 == "alice" }, comments: ["3"])
        XCTAssertNil(view.highlighted)
        XCTAssertNil(view.onlyBy)
        XCTAssertTrue(view.peeked.isEmpty)
        // A school's name is many people's.
        XCTAssertFalse(view.person("國立臺灣大學", key: nil, blocked: false, canBlock: false) { _ in }.canPick)
    }

    func testAFeedsFiltersAreKeptUntilASpaceLocks() {
        let kept = KeptFeedFilters()
        kept.keep("u1:a", FeedFilters(read: .all, source: "ptt:Stock", latestSort: .hot))
        XCTAssertEqual(kept.of("u1:a").source, "ptt:Stock")
        XCTAssertEqual(kept.of("u1:b"), FeedFilters())
        kept.clear()
        XCTAssertEqual(kept.of("u1:a"), FeedFilters())
    }
}
