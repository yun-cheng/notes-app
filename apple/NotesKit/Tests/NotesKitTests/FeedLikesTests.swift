import Foundation
import Testing
@testable import NotesKit

@Suite struct FeedLikesTests {
    private func post(_ id: String, at: Int64, likes: Int? = nil) -> StreamItem {
        let feed = CardFeedSource(platform: "dcard", dcardLikeCount: likes)
        let card = Card(
            id: id, vaultId: "v-feed", updatedAt: at, deleted: false, seq: 1,
            payload: ["type": .string("note"), "title": .string(id), "createdAt": .int(at), "feed": feed.json]
        )
        return StreamItem(card: card, day: "2026-12-28", at: at)
    }

    @Test func pickingTheOneThatsOnTakesItBack() {
        #expect(FeedVote.after(0, picking: 1) == 1)
        #expect(FeedVote.after(1, picking: 1) == 0)
        #expect(FeedVote.after(1, picking: -1) == -1)
        #expect(FeedVote.after(-1, picking: -1) == 0)
    }

    @Test func saysWhatWasTakenBackExceptInForYou() {
        #expect(FeedVote.toast(from: 0, to: 1, saysTakenBack: false) == "Liked · boosts similar topics & author")
        #expect(FeedVote.toast(from: 1, to: -1, saysTakenBack: false) == "Dialed down similar topics & author")
        #expect(FeedVote.toast(from: 1, to: 0, saysTakenBack: true) == "Removed like")
        #expect(FeedVote.toast(from: -1, to: 0, saysTakenBack: true) == "No longer shown less")
        #expect(FeedVote.toast(from: 1, to: 0, saysTakenBack: false) == nil)
        #expect(FeedVote.toast(from: -1, to: 0, saysTakenBack: false) == nil)
    }

    @Test func readAndSavedSortsAreNamedForTheirTime() {
        #expect(FeedReadSort.allCases.map { $0.label(saved: false) } == ["Read time", "Rank"])
        #expect(FeedReadSort.allCases.map { $0.label(saved: true) } == ["Saved time", "Rank"])
    }

    @Test func byTimePutsTheLatestReadFirstThenTheBetterRankedThenTheNewer() {
        let items = [post("a", at: 1), post("b", at: 2), post("c", at: 3), post("d", at: 4)]
        #expect(FeedOrder.byTime(items, times: ["a": 50, "b": 90]).map(\.card.id) == ["b", "a", "d", "c"])
        #expect(FeedOrder.byTime(items, times: [:], scores: ["a": 9]).map(\.card.id) == ["a", "d", "c", "b"])
    }

    @Test func hotWeighsLikesAgainstAge() {
        let hour: Int64 = 3_600_000, now = 1000 * hour
        let items = [
            post("old", at: now - 200 * hour, likes: 500),
            post("fresh", at: now - hour, likes: 60),
            post("none", at: now),
        ]
        #expect(FeedOrder.byHeat(items, nowMs: now).map(\.card.id) == ["fresh", "old", "none"])
    }
}
