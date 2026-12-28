import Foundation
@testable import NotesKit
import Testing

/// The same cases as Android's `FeedCommentsTest`.
struct FeedCommentsTests {
    private func line(_ floor: Int, _ tag: String, _ user: String, _ content: String, to end: Int? = nil) -> MergedPttComment {
        MergedPttComment(
            tag: tag, userId: user, content: content, time: "", floor: floor, endFloor: end ?? floor,
            lineCount: (end ?? floor) - floor + 1, id: "\(floor)"
        )
    }

    private var ptt: [MergedPttComment] {
        [
            line(1, "推", "alice", "Good read"),
            line(2, "→", "op_dev", "Thanks, 12 more to come", to: 4),
            line(5, "噓", "Bob", "No"),
            line(12, "推", "noisy", "good good"),
        ]
    }

    @Test func blockedNamesMatchWithoutTheAtSignOrNickname() {
        #expect(FeedComments.authorMatchKey(" @Alice (小愛) ") == "alice")
        #expect(FeedComments.authorMatchKey("(only)") == "(only)")
        #expect(FeedComments.blockedKeys(["@ALICE", "alice (x)", " "]) == ["alice"])
        #expect(FeedComments.withBlocked(["bob", "Alice (x)"], author: "alice", block: false) == ["bob"])
        #expect(FeedComments.withBlocked(["bob"], author: "@Alice", block: true) == ["bob", "Alice"])
        #expect(FeedComments.withBlocked(["ming"], author: "大明", authorKey: "persona:ming", block: false) == [])
    }

    @Test func onDcardOnlyOnePersonsNameCanBeBlocked() {
        let blocked: Set = ["ming", "國立臺灣大學"]
        #expect(FeedComments.isDcardBlocked(author: "大明", authorKey: "persona:ming", blocked: blocked))
        #expect(FeedComments.isDcardBlocked(author: "@ming", authorKey: "persona:other", blocked: blocked))
        #expect(!FeedComments.isDcardBlocked(author: "國立臺灣大學", authorKey: nil, blocked: blocked))
        #expect(!FeedComments.isDcardBlocked(author: "@ming", authorKey: "op", blocked: blocked))
        #expect(!FeedComments.canBlockDcard(author: "匿名", authorKey: "persona:x"))
    }

    @Test func pttCommentsFilterAndSearch() {
        func floors(_ filter: PttCommentFilter = .all, onlyBy: String? = nil, query: String = "", blocked: Set<String> = []) -> [Int] {
            FeedComments.filterPtt(ptt, filter: filter, postAuthor: "OP_dev", onlyBy: onlyBy, query: query, blocked: blocked).map(\.floor)
        }
        #expect(floors(.up) == [1, 12])
        #expect(floors(.down) == [5])
        #expect(floors(.op) == [2])
        #expect(FeedComments.filterPtt(ptt, filter: .op).isEmpty)
        #expect(floors(onlyBy: "bob") == [5])
        #expect(floors(query: "GOOD") == [1, 12])
        #expect(floors(query: "good", blocked: ["noisy"]) == [1])
        // A number said as a floor finds only that floor; a bare one, words with it too.
        #expect(floors(query: "#12") == [12])
        #expect(floors(query: "12樓") == [12])
        #expect(floors(query: "12", blocked: ["noisy"]) == [2, 12])
        #expect(floors(query: "3F") == [2])
    }

    @Test func dcardCommentsFilterAndSearch() {
        let comments = [
            DcardComment(floor: 1, author: "國立臺灣大學", content: "B2 is right", likeCount: 5),
            DcardComment(floor: 2, author: "@ming", content: "hello", subComments: [
                DcardSubComment(subFloor: 1, author: "原PO", content: "yes", isHost: true),
                DcardSubComment(subFloor: 2, author: "@mei", content: "Why?"),
            ]),
        ]
        func floors(onlyBy: String? = nil, query: String = "", blocked: Set<String> = []) -> [Int] {
            FeedComments.filterDcard(comments, onlyBy: onlyBy, query: query, blocked: blocked).map(\.floor)
        }
        #expect(FeedComments.countDcard(comments, .popular) == 1)
        #expect(FeedComments.countDcard(comments, .host) == 1)
        #expect(floors(onlyBy: "persona:mei") == [2])
        #expect(floors(query: "b2") == [1, 2])
        #expect(floors(query: "B2-2") == [2])
        #expect(floors(query: "B2-9") == [])
        #expect(floors(query: "why") == [2])
        #expect(floors(query: "why", blocked: ["mei"]) == [])
    }

    @Test func aPttCommentSaysHowLongAgoUntilAWeek() {
        // 2026-12-21 18:10 in Taiwan.
        let at: Int64 = 1_797_847_800_000
        #expect(FeedComments.pttTime("12/21 18:10", postCreatedAt: at - 60_000, nowMs: at + 5 * 3_600_000) == "5h")
        #expect(FeedComments.pttTime("12/21 18:10", postCreatedAt: at - 60_000, nowMs: at + 8 * 86_400_000) == "12/21 18:10")
        #expect(FeedComments.pttTime(" soon ", postCreatedAt: at, nowMs: at) == "soon")
    }

    @Test func theLikelyPasswordForALinkOpenedOutside() {
        let posted: Int64 = 1_797_847_800_000 // 2026-12-21 in Taipei
        func likely(_ unlocked: String? = nil, typed: String = "", uploaded: String? = nil) -> String? {
            ShortMediaLink.likelyPassword(unlockedWith: unlocked, typed: typed, uploadDate: uploaded, postCreatedAt: posted, nowMs: posted + 86_400_000)
        }
        #expect(likely("77", typed: "88") == "77")
        #expect(likely(typed: " 88 ", uploaded: "2026/1/4") == "88")
        #expect(likely(uploaded: "2026/1/4") == "0104")
        #expect(likely(uploaded: "2026/13/40") == "1221")
        #expect(likely() == "1221")
    }
}
