import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

/// Read status and new-post counts going between an account's devices.
@MainActor
final class FeedReadSyncTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!
    private let feedId = "v-feed-reads"

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        let now = Repository.milliseconds()
        let feed = FakeNotesHttpServer.makeVault(
            id: feedId, name: "Feeds", ownerId: server.snapshot().account.id,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true)), createdAt: 2_000
        )
        server.withState { s in
            s.vaults.append(feed)
            for n in 1...3 {
                s.seq += 1
                s.records["post-\(n)"] = CardRecord(
                    id: "post-\(n)", vault_id: feed.id, updated_at: now, deleted: false, seq: s.seq,
                    payload: #"{"type":"note","title":"Post \#(n)","content":{"type":"doc","content":[]},"tags":[],"createdAt":\#(now - 5_000_000),"feed":{"platform":"dcard","author":"Someone","importedAt":\#(now - Int64(n) * 1_000)}}"#
                )
            }
        }
        model = try await NotesTestEnv.startSignedIn(server: server)
        try await NotesTestEnv.waitUntil { self.model.vault(self.feedId) != nil && self.model.card("post-3") != nil }
        // A feed counts once it's been opened a first time.
        XCTAssertEqual(unread, 0)
        model.markVaultSeen(feedId, at: now - 10_000_000, feedAt: now - 10_000)
    }

    override func tearDown() async throws {
        if let model, let server { await NotesTestEnv.tearDown(model: model, server: server) }
    }

    private var unread: Int { model.vault(feedId).map(model.unreadCount(for:)) ?? -1 }

    func testReadsGoToTheServerAndComeBackFromOtherDevices() async throws {
        XCTAssertEqual(unread, 3)
        model.markFeedCardRead("post-1")
        XCTAssertEqual(unread, 2)
        let sent = await model.syncFeedReads()
        XCTAssertTrue(sent)
        XCTAssertEqual(server.snapshot().feedReads["post-1"]?.read, true)

        // Another device reads one post and marks the first unread again.
        let later = Repository.milliseconds() + 5_000
        server.withState { s in
            s.feedReads["post-2"] = FeedReadChange(cardId: "post-2", at: later, read: true)
            s.feedReads["post-1"] = FeedReadChange(cardId: "post-1", at: later, read: false)
        }
        let received = await model.syncFeedReads()
        XCTAssertTrue(received)
        XCTAssertTrue(model.isFeedCardRead("post-2"))
        XCTAssertFalse(model.isFeedCardRead("post-1"))
        XCTAssertEqual(model.remoteFeedReads.read, ["post-2"])
        XCTAssertEqual(model.remoteFeedReads.unread, ["post-1"])
        XCTAssertEqual(unread, 2)
    }

    func testAReadIsSentByItselfAMomentLater() async throws {
        model.markFeedCardRead("post-3")
        try await NotesTestEnv.waitUntil { self.server.snapshot().feedReads["post-3"]?.read == true }
    }

    func testVisitingAFeedClearsItsCountUntilMoreArrive() async throws {
        model.markAllSeen(feedId)
        XCTAssertEqual(unread, 0)
        // Published long before the visit, but it reached the feed after.
        try await arrive("post-new", from: "dcard")
        XCTAssertEqual(unread, 1)
        model.revisit(feedId)
        XCTAssertEqual(unread, 0)
    }

    func testAFeedKnowsTheSitesItsPostsComeFromAsTheyArrive() async throws {
        XCTAssertEqual(model.feedPlatforms(in: feedId), ["dcard"])
        XCTAssertEqual(model.feedPlatforms(in: "another"), [])
        try await arrive("post-ptt", from: "PTT")
        XCTAssertEqual(model.feedPlatforms(in: feedId), ["dcard", "ptt"])
    }

    private func arrive(_ id: String, from platform: String) async throws {
        let now = Repository.milliseconds()
        let feedId = feedId
        server.withState { s in
            s.seq += 1
            s.records[id] = CardRecord(
                id: id, vault_id: feedId, updated_at: now, deleted: false, seq: s.seq,
                payload: #"{"type":"note","title":"New","content":{"type":"doc","content":[]},"tags":[],"createdAt":\#(now - 9_000_000),"feed":{"platform":"\#(platform)","author":"Someone","importedAt":\#(now + 1_000)}}"#
            )
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.card(id) != nil }
    }
}
