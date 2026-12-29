import Foundation
import Testing

@testable import NotesKit

/// A server in memory: last write wins by `updated_at`, like the real one.
actor FakeServer: SyncAPI {
    var records: [String: CardRecord] = [:]
    var seq: Int64 = 0
    var vaultList: [Vault] = [personal]
    var reachable = true
    var sessionEnded = false
    var goneIds: [String] = []
    /// How many cards a pull gives at most, and how many pulls there have been.
    var pageSize = Int.max
    var pulls = 0

    func setReachable(_ value: Bool) { reachable = value }
    func endSession() { sessionEnded = true }

    func put(_ record: CardRecord) {
        seq += 1
        var r = record
        r.seq = seq
        records[r.id] = r
    }

    func push(_ batch: [CardRecord]) async throws -> [PushResult] {
        guard reachable else { throw APIError.offline }
        if sessionEnded { throw APIError.signedOut }
        return batch.map { local in
            if let current = records[local.id], current.seq != local.seq {
                if local.updated_at > current.updated_at {
                    put(local)
                    return .clientWon(id: local.id, seq: seq, loser: current)
                }
                return .serverWon(id: local.id, server: current)
            }
            put(local)
            return .ok(id: local.id, seq: seq)
        }
    }

    func pull(since: Int64) async throws -> PullResponse {
        guard reachable else { throw APIError.offline }
        pulls += 1
        let newer = records.values.filter { $0.seq > since }.sorted { $0.seq < $1.seq }
        let page = Array(newer.prefix(pageSize))
        return PullResponse(records: page, gone: goneIds, next: page.last?.seq ?? since, more: newer.count > page.count)
    }

    func vaults() async throws -> [Vault] {
        guard reachable else { throw APIError.offline }
        if sessionEnded { throw APIError.signedOut }
        return vaultList
    }

    func shared() async throws -> SharedResponse { SharedResponse(cards: [], vaults: [], comments: [CommentCount(card_id: "c-talk", open: 2)]) }

    func syncCreateVault(_ changes: VaultChanges) async throws -> Vault? {
        guard reachable else { throw APIError.offline }
        let id = changes.id ?? UUID().uuidString.lowercased()
        if let existing = vaultList.first(where: { $0.id == id }) { return existing }
        let v = VaultOps.newLocalVault(id: id, ownerId: "u1", changes: changes, now: 100)
        vaultList.append(v)
        return v
    }

    func syncUpdateVault(_ id: String, _ changes: VaultChanges) async throws -> Vault? {
        guard reachable else { throw APIError.offline }
        guard let idx = vaultList.firstIndex(where: { $0.id == id }) else { throw APIError.status(404) }
        vaultList[idx] = VaultOps.apply(changes, to: vaultList[idx])
        return vaultList[idx]
    }

    func setGone(_ ids: [String]) { goneIds = ids }
    func setPageSize(_ n: Int) { pageSize = n }
    func setVaults(_ vaults: [Vault]) { vaultList = vaults }
}

@MainActor
@Suite struct SyncTests {
    @Test func twoDevicesMeetThroughTheServer() async throws {
        let server = FakeServer()
        let a = try await makeRepo()
        let b = try await makeRepo()
        let syncA = SyncEngine(repo: a, api: server)
        let syncB = SyncEngine(repo: b, api: server)

        let note = try await a.createNote(title: "Hello")
        await syncA.sync()
        #expect(syncA.state == .idle && syncA.pending == 0)
        await syncB.sync()
        #expect(try await b.card(note.id)?.title == "Hello")
    }

    @Test func aLongPullIsPutAwayAFewPagesAtOnce() async throws {
        let server = FakeServer()
        await server.setPageSize(2)
        let a = try await makeRepo()
        let b = try await makeRepo()
        let syncB = SyncEngine(repo: b, api: server)
        await syncB.sync()
        for i in 0..<5 { _ = try await a.createNote(title: "n\(i)") }
        await SyncEngine(repo: a, api: server).sync()
        final class Count: @unchecked Sendable {
            private let lock = NSLock()
            private var n = 0
            func add() { lock.withLock { n += 1 } }
            var value: Int { lock.withLock { n } }
        }
        let changes = Count()
        await b.onChange { changes.add() }
        let before = await server.pulls
        await syncB.sync()
        #expect(await server.pulls - before >= 3)
        #expect(changes.value < 3)
        #expect(try await b.allCards().filter { !$0.deleted }.count == 5)
    }

    @Test func aConflictKeepsBothVersions() async throws {
        let server = FakeServer()
        let clockA = Clock()
        let clockB = Clock()
        clockB.now = 5_000
        let a = try await makeRepo(clockA)
        let b = try await makeRepo(clockB)
        let syncA = SyncEngine(repo: a, api: server)
        let syncB = SyncEngine(repo: b, api: server)

        let note = try await a.createNote(title: "Draft")
        await syncA.sync()
        await syncB.sync()
        try await a.update(note.id) { $0.title = "From A" }
        try await b.update(note.id) { $0.title = "From B" }
        await syncB.sync()
        await syncA.sync()

        let titles = try await a.allCards().map(\.title).sorted()
        #expect(titles == ["From A (conflict copy)", "From B"])
    }

    @Test func aTelegramMessageBroughtInOnTwoDevicesMakesNoCopy() async throws {
        let repo = try await makeRepo()
        func record(_ content: String, at: Int64, seq: Int64) -> CardRecord {
            CardRecord(
                id: "tg", vault_id: personal.id, updated_at: at, deleted: false, seq: seq,
                payload: #"{"type":"note","title":"","tags":[],"createdAt":5,"telegram":{"chat":"42","id":9},"content":"# + content + "}"
            )
        }
        let android = #"{"content":[{"attrs":{"height":960.0,"id":"p","width":1280.0},"type":"photo"}],"type":"doc"}"#
        let web = #"{"type":"doc","content":[{"type":"photo","attrs":{"id":"p","width":1280,"height":960}}]}"#
        try await repo.saveConflictCopy(loser: record(android, at: 2, seq: 0), winner: record(web, at: 3, seq: 5))
        #expect(try await repo.allCards().isEmpty)
        #expect(ConflictCopy.sameJson(["a": .int(960)], ["a": .double(960)]))
        #expect(!ConflictCopy.sameJson(["a": .int(960)], ["a": .double(960.5)]))

        let typed = #"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Typed here"}]}]}"#
        try await repo.saveConflictCopy(loser: record(typed, at: 2, seq: 0), winner: record(web, at: 3, seq: 5))
        let copy = try #require(try await repo.allCards().first)
        #expect(ConflictCopy.isOne(copy))
        #expect(copy.telegram == nil)
    }

    @Test func countsOnlyThePullsThatGotThrough() async throws {
        let server = FakeServer()
        let sync = SyncEngine(repo: try await makeRepo(), api: server)
        await sync.sync()
        #expect(sync.pulls == 1)
        await server.setReachable(false)
        await sync.sync()
        #expect(sync.pulls == 1)
        await server.setReachable(true)
        await sync.sync()
        #expect(sync.pulls == 2)
    }

    @Test func offlineKeepsChangesWaiting() async throws {
        let server = FakeServer()
        await server.setReachable(false)
        let repo = try await makeRepo()
        let sync = SyncEngine(repo: repo, api: server)
        _ = try await repo.createTodo(title: "Call Mum")
        await sync.sync()
        #expect(sync.state == .offline && sync.pending == 1)
        #expect(sync.summary == "Offline, 1 change waiting")
        await server.setReachable(true)
        await sync.sync()
        #expect(sync.state == .idle && sync.pending == 0)
    }

    @Test func anEndedSessionKeepsChangesForTheNextSignIn() async throws {
        let server = FakeServer()
        let repo = try await makeRepo()
        let sync = SyncEngine(repo: repo, api: server)
        _ = try await repo.createNote(title: "Sent")
        await sync.sync()
        #expect(try await !repo.hasUnsent())
        await server.endSession()
        _ = try await repo.createNote(title: "First")
        await sync.sync()
        #expect(sync.state == .signedOut && sync.pending == 1)
        // More written meanwhile is counted.
        _ = try await repo.createNote(title: "Second")
        await sync.sync()
        #expect(sync.state == .signedOut && sync.pending == 2)
        #expect(try await repo.hasUnsent())
        // Signed in again: a new engine on the same database sends them.
        let back = FakeServer()
        let again = SyncEngine(repo: repo, api: back)
        await again.sync()
        #expect(again.state == .idle && again.pending == 0)
        #expect(await back.records.count == 2)
        #expect(try await !repo.hasUnsent())
    }

    @Test func aBlankCardNeverSentIsNothingToLose() async throws {
        let repo = try await makeRepo()
        _ = try await repo.createNote(title: "")
        #expect(try await !repo.hasUnsent())
    }

    @Test func aCardMovedOutOfReachLeavesTheDevice() async throws {
        let server = FakeServer()
        let repo = try await makeRepo()
        let sync = SyncEngine(repo: repo, api: server)
        let note = try await repo.createNote(title: "Moving")
        await sync.sync()
        await server.setGone([note.id])
        await sync.sync()
        #expect(try await repo.card(note.id) == nil)
        #expect(try await repo.commentCounts() == ["c-talk": 2])
    }

    @Test func aWithheldVaultKeepsNoCards() async throws {
        let server = FakeServer()
        let repo = try await makeRepo()
        let sync = SyncEngine(repo: repo, api: server)
        _ = try await repo.createNote(title: "Before the PIN")
        await sync.sync()
        var held = personal
        held.withheld = true
        await server.setVaults([held])
        await sync.sync()
        #expect(try await repo.allCards().isEmpty)
        await server.setVaults([personal])
        await sync.sync()
        #expect(try await repo.allCards().map(\.title) == ["Before the PIN"])
    }

    @Test func anEditDuringAPushThatLostIsKept() async throws {
        let repo = try await makeRepo()
        let note = try await repo.createNote(title: "Mine")
        let sent = try #require(try await repo.pushable().first)
        try await repo.update(note.id) { $0.title = "Mine, edited" }
        let server = CardRecord(id: note.id, vault_id: "v1", updated_at: 99_999, deleted: false, seq: 4, payload: #"{"type":"note","title":"Theirs","content":{"type":"doc"},"tags":[]}"#)
        #expect(try await repo.forceRemote(server, ifUpdatedAt: sent.updated_at) == false)
        #expect(try await repo.card(note.id)?.title == "Mine, edited")
    }

    @Test func offlineVaultCreateAndUpdateSyncsBeforeCards() async throws {
        let server = FakeServer()
        await server.setReachable(false)
        let a = try await makeRepo()
        let b = try await makeRepo()
        let syncA = SyncEngine(repo: a, api: server)
        let syncB = SyncEngine(repo: b, api: server)
        let v = try await a.createVaultLocal(ownerId: "u1", changes: VaultChanges(id: "offline-vault-1", name: "Trip"))
        try await a.updateVaultLocal(id: v.id, changes: VaultChanges(name: "Kyoto Trip"))
        let note = try await a.createNote(title: "Book Shinkansen", vaultId: v.id)
        await syncA.sync()
        #expect(syncA.state == .offline && syncA.pending == 2)
        await server.setReachable(true)
        await syncA.sync()
        #expect(syncA.state == .idle && syncA.pending == 0)
        await syncB.sync()
        #expect(try await b.vaults().first(where: { $0.id == v.id })?.name == "Kyoto Trip")
        #expect(try await b.card(note.id)?.vaultId == v.id)
    }
}
