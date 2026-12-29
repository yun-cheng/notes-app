import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

/// Posts scrolled past unopened: counted once between refreshes, kept only where they may be, and used from the next ranking.
@MainActor
final class FeedPassesAppTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!
    private var account: String { model.accountId }

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
        FeedSignalsStore.shared.setAccount(account)
    }

    override func tearDown() async throws {
        FeedSignalsStore.shared.setAccount("")
        if let model, let server {
            FeedPassStore.shared.clear(accountId: model.accountId)
            FeedInteractionsStore.shared.clear()
            FeedDigestCacheStore.shared.clear()
            await NotesTestEnv.tearDown(model: model, server: server)
        }
    }

    private func post(_ id: String, space: String = "v", hoursAgo: Double = 1, comments: Int? = nil) -> Card {
        let at = Repository.milliseconds() - Int64(hoursAgo * 3_600_000)
        var feed: [String: JSONValue] = ["platform": .string("dcard"), "externalId": .string(id), "source": .string("Dcard"), "author": .string(id)]
        if let comments { feed["dcardCommentCount"] = .int(Int64(comments)) }
        return Card(id: id, vaultId: space, updatedAt: at, deleted: false, seq: 1, payload: [
            "type": .string("note"), "title": .string("Post \(id)"), "createdAt": .int(at), "feed": .object(feed),
        ])
    }

    @discardableResult
    private func skip(_ id: String) -> Bool {
        let model = model!, account = account
        return FeedSignalsStore.shared.queue(
            accountId: account, cardId: id, signal: "skip", api: model.api, isCurrentAccount: { model.accountId == account }
        )
    }

    private var stored: String {
        UserDefaults.standard.data(forKey: FeedPassStore.storageKey(account)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    func testAPostCountsOnceUntilTheFeedIsRefreshedAndTheServerIsToldFirst() async throws {
        XCTAssertTrue(skip("a"))
        XCTAssertFalse(skip("a"))
        await FeedSignalsStore.shared.settle()
        XCTAssertEqual(server.snapshot().feedBatchEvents, [[FeedFeedbackEvent(cardId: "a", signal: "skip", passed: true)]])
        XCTAssertFalse(skip("a"))
        FeedSignalsStore.shared.startPassRound(["a"])
        XCTAssertTrue(skip("a"))
        FeedSignalsStore.shared.recordEngaged(cardId: "a")
        FeedSignalsStore.shared.startPassRound(["a"])
        XCTAssertFalse(skip("a"))
    }

    func testEngagingWithAPostForgetsItsPass() {
        FeedPassStore.shared.note(accountId: account, card: post("a", comments: 4))
        XCTAssertEqual(FeedPassStore.shared.passes(accountId: account), ["a": FeedPass(times: 1, comments: 4)])
        FeedSignalsStore.shared.recordEngaged(cardId: "a")
        XCTAssertEqual(FeedPassStore.shared.passes(accountId: account), [:])
    }

    func testPrivateSpacesPostsAreNeverWrittenToTheDevice() {
        let store = FeedPassStore.shared
        store.setOpenSpaces(["open"], accountId: account)
        store.note(accountId: account, card: post("shown", space: "open"))
        store.note(accountId: account, card: post("secret", space: "pin"))
        XCTAssertTrue(stored.contains("shown"))
        XCTAssertFalse(stored.contains("secret"))
        XCTAssertEqual(store.passes(accountId: account).count, 2)

        store.clearMemory()
        XCTAssertEqual(Array(store.passes(accountId: account).keys), ["shown"])
        store.setOpenSpaces([], accountId: account)
        XCTAssertFalse(stored.contains("shown"))
    }

    func testResetAndSignOutForgetThem() {
        let store = FeedPassStore.shared
        store.setOpenSpaces(["v"], accountId: account)
        store.note(accountId: account, card: post("a"))
        store.forgetAll(accountId: account)
        XCTAssertEqual(store.passes(accountId: account), [:])
        XCTAssertEqual(stored, "")
        store.note(accountId: account, card: post("a"))
        store.clear(accountId: account)
        XCTAssertEqual(store.passes(accountId: account), [:])
        XCTAssertEqual(stored, "")
    }

    func testARefreshTakesTheServersCountsAndLeavesTheOrderToWhoeverAskedForIt() async throws {
        let feed = FakeNotesHttpServer.makeVault(
            id: "v-pass-\(account)", name: "Feeds", ownerId: account, chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))
        )
        server.withState {
            $0.vaults.append(feed)
            $0.feedPasses = ["a": FeedPass(times: 2, comments: 7)]
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(feed.id) != nil }
        let model = model!, account = account
        func refreshed() async throws -> Int64 {
            await FeedDigestCacheStore.shared.revalidateIfNeeded(
                accountId: account, vault: feed, lockedVaults: [], api: model.api, privateSpaces: [], force: true,
                isCurrentAccount: { model.accountId == account }
            )
            return try XCTUnwrap(FeedDigestCacheStore.shared.entry(accountId: account, vaultId: feed.id)).rankingSnapshot.nowMs
        }
        let first = try await refreshed()
        XCTAssertEqual(FeedPassStore.shared.passes(accountId: account), ["a": FeedPass(times: 2, comments: 7)])
        server.withState { $0.feedPasses = ["a": FeedPass(times: 3, comments: 7)] }
        try await Task.sleep(for: .milliseconds(5))
        let again = try await refreshed()
        XCTAssertEqual(again, first)
        XCTAssertEqual(FeedPassStore.shared.passes(accountId: account), ["a": FeedPass(times: 3, comments: 7)])
    }

    func testSpacesRankedAgainShareOneTimeSoOneLockingLeavesAllFeedsAsItIs() async throws {
        let feeds = ["one", "two", "three"].map { name in
            FakeNotesHttpServer.makeVault(
                id: "v-\(name)-\(account)", name: name, ownerId: account, chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))
            )
        }
        server.withState { $0.vaults += feeds }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { feeds.allSatisfy { self.model.vault($0.id) != nil } }
        let model = model!, account = account, store = FeedDigestCacheStore.shared
        for feed in feeds {
            await store.revalidateIfNeeded(
                accountId: account, vault: feed, lockedVaults: [], api: model.api, privateSpaces: [], force: true,
                isCurrentAccount: { model.accountId == account }
            )
            try await Task.sleep(for: .milliseconds(3))
        }
        func times() -> [Int64] { feeds.compactMap { store.entry(accountId: account, vaultId: $0.id)?.rankingSnapshot.nowMs } }
        let before = try XCTUnwrap(times().max())
        store.rankAgain(accountId: account, vaultIds: feeds.map(\.id), profile: FeedTasteProfile())
        XCTAssertEqual(times().count, 3)
        XCTAssertEqual(Set(times()).count, 1)
        XCTAssertGreaterThan(times()[0], before)
    }

    /// Refresh puts the list in another order: an entry's new row can come before its old one goes.
    func testARowMadeAgainKeepsItsPlaceOnceTheOldOneGoes() {
        final class Row {}
        let places = StreamPlaces()
        let (old, new) = (Row(), Row())
        let (before, after) = (CGRect(x: 0, y: 700, width: 300, height: 100), CGRect(x: 0, y: 0, width: 300, height: 100))
        places.note("a", part: nil, frame: before, by: old)
        places.note("a", part: "bubble", frame: before, by: old)
        places.note("a", part: nil, frame: after, by: new)
        places.note("a", part: "bubble", frame: after, by: new)
        places.forget("a", part: nil, by: old)
        places.forget("a", part: "bubble", by: old)
        XCTAssertEqual(places.rows["a"], after)
        XCTAssertEqual(places.solid["a"]?["bubble"], after)
        places.forget("a", part: nil, by: new)
        places.forget("a", part: "bubble", by: new)
        XCTAssertNil(places.rows["a"])
        XCTAssertNil(places.solid["a"]?["bubble"])
    }

    func testAnotherSpaceLockingLeavesTheOrderBeingReadAsItIs() {
        let open = "\(account):open", locked = "\(account):pin", all = "\(account):all"
        defer { [open, locked, all].forEach(FeedOrders.forget) }
        for feed in [open, locked, all] {
            FeedOrders.keep(feed, view: "v", ids: ["a", "secret", "b"])
            _ = FeedOrders.passes(feed, view: "v") { ["a": FeedPass(times: 1), "secret": FeedPass(times: 2)] }
        }
        FeedOrders.forget(spaces: ["pin"]) { ["a": "open", "b": "open", "secret": "pin"][$0] }
        for feed in [open, all] {
            XCTAssertEqual(FeedOrders.ids(feed, view: "v"), ["a", "b"])
            XCTAssertEqual(FeedOrders.passes(feed, view: "v") { ["b": FeedPass(times: 3)] }, ["a": FeedPass(times: 1)])
        }
        XCTAssertNil(FeedOrders.ids(locked, view: "v"))
        XCTAssertEqual(FeedOrders.passes(locked, view: "v") { [:] }, [:])
    }

    func testAPassMovesAPostOnlyOnceTheFeedIsRankedAgain() {
        let cards = [post("new", hoursAgo: 1), post("old", hoursAgo: 3)]
        let feed = "\(account):passes"
        defer { FeedOrders.forget(feed) }
        let list = FeedStoryList()
        var passes: [String: FeedPass] = [:]
        var changes = 0
        let now = Repository.milliseconds()
        func order() -> [String] {
            changes += 1
            list.rank(
                FeedStoryList.Input(
                    feed: feed, view: "for-you", mode: .forYou, cards: changes, revisions: [FeedOrders.generation], picksFromOutside: true,
                    ranking: FeedRankingSnapshot(profile: FeedTasteProfile(), votes: [:], nowMs: now), ready: true, settings: [:]
                ),
                cards: { cards }, ai: { _ in nil }, isMuted: { _ in false }, embeddings: { [:] }, passes: { passes }
            )
            return list.stories.map(\.primary.card.id)
        }
        XCTAssertEqual(order(), ["new", "old"])
        let version = list.version
        passes = ["new": FeedPass(times: 2)]
        XCTAssertEqual(order(), ["new", "old"])
        XCTAssertEqual(list.version, version)
        XCTAssertEqual(list.story("new")?.primary.reasons.contains { $0.text == "Scrolled past twice" }, false)
        FeedOrders.forget(feed)
        XCTAssertEqual(order(), ["old", "new"])
        XCTAssertGreaterThan(list.version, version)
        XCTAssertEqual(list.story("new")?.primary.reasons.contains { $0.text == "Scrolled past twice" }, true)
    }
}
