import Testing
@testable import NotesKit

/// What the open space marks as seen (`SpaceVisit`).
@Suite struct SpaceVisitTests {
    private let opened: Int64 = 1_000_000

    /// A feed opened with a post that came at 500.
    private func openedFeed() -> SpaceVisit {
        var visit = SpaceVisit()
        #expect(step(&visit, feedAt: 500, now: opened) == Newest(at: 400, feedAt: 500))
        return visit
    }

    private func step(
        _ visit: inout SpaceVisit, _ vaultId: String = "feed", at: Int64 = 400, feedAt: Int64 = 0, writtenAt: Int64 = 0,
        counts: Bool = true, unread: Bool = false, refreshes: Int = 0, revisitedAt: Int64 = 0, now: Int64
    ) -> Newest? {
        visit.update(
            vaultId: vaultId, newest: Newest(at: at, feedAt: feedAt, writtenAt: writtenAt), counts: counts, markedUnread: unread,
            refreshes: refreshes, revisitedAt: revisitedAt, now: now
        )
    }

    @Test func whatTheOpeningSyncBringsBelongsToTheVisit() {
        var visit = openedFeed()
        #expect(step(&visit, feedAt: 900, now: opened + 14_999) == Newest(at: 400, feedAt: 900))
    }

    @Test func aFeedLeftOpenDoesNotKeepMarkingPostsSeen() {
        var visit = openedFeed()
        #expect(step(&visit, at: 800, feedAt: 900, now: opened + 15_000) == nil)
    }

    @Test func refreshingOrClickingAgainIsAVisit() {
        var visit = openedFeed()
        #expect(step(&visit, feedAt: 900, refreshes: 1, now: opened + 60_000) == Newest(at: 400, feedAt: 900))
        #expect(step(&visit, feedAt: 950, refreshes: 1, now: opened + 120_000) == nil)
        #expect(step(&visit, feedAt: 960, refreshes: 1, revisitedAt: opened + 120_000, now: opened + 121_000) == Newest(at: 400, feedAt: 960))
    }

    @Test func messagesAreSeenAsTheyComeInWithoutTheFeedsPosts() {
        var visit = openedFeed()
        #expect(step(&visit, at: 990, feedAt: 900, writtenAt: 700, now: opened + 60_000) == Newest(at: 700))
        #expect(step(&visit, at: 990, feedAt: 900, writtenAt: 700, now: opened + 61_000) == nil)
    }

    @Test func markedUnreadWhileOpenItStaysSoUntilOpenedAgain() {
        var visit = openedFeed()
        #expect(step(&visit, writtenAt: 700, unread: true, now: opened + 1_000) == nil)
        #expect(step(&visit, "other", counts: false, now: opened + 2_000) == nil)
        #expect(step(&visit, unread: true, now: opened + 3_000) == Newest(at: 400))
    }

    @Test func anEmptySpaceMarkedUnreadIsSeenNow() {
        var visit = SpaceVisit()
        #expect(step(&visit, at: 0, counts: false, unread: true, now: opened) == Newest(at: opened))
    }
}
