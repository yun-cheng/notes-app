import Foundation
@testable import NotesKit
import Testing

struct FeedCheckInTests {
    private func space(_ id: String, _ name: String) -> Vault {
        Vault(id: id, name: name, owner_id: "u", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false)
    }

    private func suggestion(_ bucket: FeedTasteSuggestion.Bucket, _ key: String, _ learned: Double) -> FeedTasteSuggestion {
        FeedTasteSuggestion(bucket: bucket, key: key, display: key, learned: learned, reason: "")
    }

    @Test func savesOnlyWhatWasPickedAndKeepsTheRest() {
        let profile = FeedTasteProfile(labelWeights: ["ai": 1])
        let patch = FeedCheckIn.patch(profile, [suggestion(.labelWeights, "nba", 1.2), suggestion(.authorWeights, "bob", -0.9)], done: true)
        #expect(patch.labelWeights == ["ai": 1, "nba": 2])
        #expect(patch.authorWeights == ["bob": -2])
        #expect(patch.kindWeights == nil && patch.sourceWeights == nil)
        #expect(patch.dismissCheckIn == true)
        #expect(FeedCheckIn.patch(profile, [suggestion(.kindWeights, "news", 1)], done: false).dismissCheckIn == nil)
    }

    @Test func followsInTheSpaceWithPtt() {
        let notes = space("notes", "Notes"), ptt = space("ptt", "PTT boards"), mixed = space("mixed", "Taiwan"), pttx = space("x", "PTTish")
        let all = [notes, pttx, mixed, ptt]
        func into(_ current: String?, _ locked: Set<String> = [], withPtt: [String] = ["mixed"]) -> String? {
            FeedCheckIn.followIn(all, current: current, locked: locked, withPtt: withPtt)?.id
        }
        #expect(into("mixed") == "mixed")
        #expect(into("notes") == "ptt")
        #expect(into(nil) == "ptt")
        #expect(into(nil, ["ptt"]) == "mixed")
        #expect(into(nil, ["ptt", "mixed"]) == nil)
        #expect(into(nil, ["ptt"], withPtt: []) == nil)
    }
}
