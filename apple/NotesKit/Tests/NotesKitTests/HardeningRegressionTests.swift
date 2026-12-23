import CryptoKit
import Foundation
import Testing

@testable import NotesKit

private actor RefusingSyncServer: SyncAPI {
    var serverCard: CardRecord
    var pushedBatches: [[CardRecord]] = []
    var vaultList: [Vault]

    init(serverCard: CardRecord, vaults: [Vault]) {
        self.serverCard = serverCard
        self.vaultList = vaults
    }

    func push(_ batch: [CardRecord]) async throws -> [PushResult] {
        pushedBatches.append(batch)
        return batch.map { local in
            if local.id == serverCard.id {
                return .refused(id: local.id, server: serverCard)
            }
            return .ok(id: local.id, seq: serverCard.seq + 10)
        }
    }

    func pull(since: Int64) async throws -> PullResponse {
        PullResponse(records: [], gone: [], next: since, more: false)
    }

    func vaults() async throws -> [Vault] { vaultList }
    func shared() async throws -> SharedResponse { SharedResponse(cards: [], vaults: [], comments: []) }
    func syncCreateVault(_ changes: VaultChanges) async throws -> Vault? { nil }
    func syncUpdateVault(_ id: String, _ changes: VaultChanges) async throws -> Vault? { nil }
}

@MainActor
@Suite struct HardeningRegressionTests {
    @Test func sqliteBusyTimeoutHandlesConcurrentConnections() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("notes-busy-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let dbPath = dir.appendingPathComponent("shared.sqlite").path

        let r1 = try Repository(path: dbPath)
        let r2 = try Repository(path: dbPath)
        _ = try await r1.applyAccess(vaults: [personal], shared: [])

        try await withThrowingTaskGroup(of: Void.self) { group in
            for i in 0..<20 {
                let target = i % 2 == 0 ? r1 : r2
                group.addTask {
                    _ = try await target.createNote(title: "Concurrent \(i)")
                }
            }
            try await group.waitForAll()
        }

        let all = try await r1.allCards()
        #expect(all.count == 20)
    }

    @Test func lockedNewEncryptedCardIsNotBlankAndStaysPushable() async throws {
        let repo = try await makeRepo()
        let key = SymmetricKey(size: .bits256)
        let encVault = Vault(
            id: "v-enc",
            name: "Secret",
            owner_id: "u1",
            lock: .pin,
            ai_access: .off,
            created_at: 2,
            pin: nil,
            hidden: false,
            encryption: ["version": 1]
        )
        _ = try await repo.applyAccess(vaults: [personal, encVault], shared: [])
        repo.keyring.set(encVault.id, key: key)

        let created = try await repo.createNote(title: "Offline encrypted note", vaultId: encVault.id)
        #expect(created.seq == 0)

        // Lock the vault before syncing (key forgotten): stored record is e1: ciphertext.
        repo.keyring.forget(encVault.id)

        let decoded = try #require(try await repo.card(created.id))
        #expect(decoded.sealed)
        #expect(!decoded.isBlank)

        let pushable = try await repo.pushable()
        #expect(pushable.map(\.id) == [created.id])
        #expect(VaultCrypto.isEncrypted(pushable[0].payload))
        #expect(try await repo.pendingCount() == 1)
        #expect(try await repo.hasUnsent())
    }

    @Test func putVaultsResetsCursorForNewlyReachableVaultAndAdvanceCursorRespectsReset() async throws {
        let repo = try await makeRepo()
        try await repo.setCursor(50)
        #expect(try await repo.cursor() == 50)

        // Newly added vault resets cursor to 0 so historical cards in that vault are pulled.
        let joined = Vault(id: "v-joined", name: "Joined", owner_id: "u2", lock: .none, ai_access: .off, created_at: 2, pin: nil, hidden: false)
        try await repo.putVaults([personal, joined])
        #expect(try await repo.cursor() == 0)

        // A stale pull batch that started at 50 must not clobber the concurrent reset back to 0.
        let advancedStale = try await repo.advanceCursor(from: 50, to: 65)
        #expect(!advancedStale)
        #expect(try await repo.cursor() == 0)

        // A pull batch starting from 0 advances cleanly.
        let advancedFresh = try await repo.advanceCursor(from: 0, to: 12)
        #expect(advancedFresh)
        #expect(try await repo.cursor() == 12)

        // Un-withholding a previously withheld vault also resets cursor to 0.
        var withheld = joined
        withheld.withheld = true
        try await repo.putVaults([personal, withheld])
        try await repo.setCursor(25)
        try await repo.putVaults([personal, joined])
        #expect(try await repo.cursor() == 0)
    }

    @Test func updatedAtIsStrictlyMonotonicUnderConstantClock() async throws {
        let repo = try Repository(path: ":memory:", now: { 5_000 })
        _ = try await repo.applyAccess(vaults: [personal], shared: [])
        let created = try await repo.createNote(title: "v1")
        let u1 = try #require(try await repo.update(created.id) { $0.title = "v2" })
        let u2 = try #require(try await repo.update(created.id) { $0.title = "v3" })
        #expect(created.updatedAt == 5_000)
        #expect(u1.updatedAt == 5_001)
        #expect(u2.updatedAt == 5_002)

        // Undo/revert must also advance updatedAt monotonically so it is never older than the undone write.
        _ = try await repo.undo()
        let undone = try #require(try await repo.card(created.id))
        #expect(undone.updatedAt == 5_003)
    }

    @Test func decryptedVaultDowngradesPendingCiphertextInPushable() async throws {
        let repo = try await makeRepo()
        let key = SymmetricKey(size: .bits256)
        let encVault = Vault(
            id: "v-dec",
            name: "Decrypted Later",
            owner_id: "u1",
            lock: .pin,
            ai_access: .off,
            created_at: 2,
            pin: nil,
            hidden: false,
            encryption: ["version": 1]
        )
        _ = try await repo.applyAccess(vaults: [personal, encVault], shared: [])
        repo.keyring.set(encVault.id, key: key)

        let note = try await repo.createNote(title: "Plaintext after decrypt", vaultId: encVault.id)

        // Vault switches to unencrypted while key is still open in keyring.
        let plainVault = Vault(
            id: "v-dec",
            name: "Decrypted Later",
            owner_id: "u1",
            lock: .none,
            ai_access: .off,
            created_at: 2,
            pin: nil,
            hidden: false,
            encryption: nil
        )
        _ = try await repo.applyAccess(vaults: [personal, plainVault], shared: [])

        let batch = try await repo.pushable()
        let rec = try #require(batch.first { $0.id == note.id })
        #expect(!VaultCrypto.isEncrypted(rec.payload))
        #expect(rec.payload.contains("Plaintext after decrypt"))
    }

    @Test func refusedForbiddenPushRecoversWithServerCopyAndHomeConflictCopy() async throws {
        let sharedVault = Vault(
            id: "v-shared",
            name: "Shared",
            owner_id: "u2",
            lock: .none,
            ai_access: .off,
            created_at: 2,
            pin: nil,
            hidden: false,
            role: .editor,
            members: 2
        )
        let serverRecord = CardRecord(
            id: "c-shared",
            vault_id: sharedVault.id,
            updated_at: 2_000,
            deleted: false,
            seq: 5,
            payload: #"{"type":"note","title":"Server Canonical","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Canonical body"}]}]},"tags":[]}"#
        )
        let repo = try await makeRepo()
        await repo.setMainVault(personal.id)
        _ = try await repo.applyAccess(vaults: [personal, sharedVault], shared: [])
        try await repo.applyRemote([serverRecord])

        // Local user edits card before role downgrade to viewer triggers server "forbidden".
        _ = try await repo.update(serverRecord.id) { $0.title = "My Unsynced Edit" }

        let server = RefusingSyncServer(serverCard: serverRecord, vaults: [personal, sharedVault])
        let engine = SyncEngine(repo: repo, api: server)
        await engine.sync()

        #expect(engine.state == .idle)
        #expect(engine.pending == 0)

        let adopted = try #require(try await repo.card(serverRecord.id))
        #expect(adopted.title == "Server Canonical")
        #expect(adopted.seq == serverRecord.seq)

        let all = try await repo.allCards()
        let conflict = try #require(all.first { $0.id != serverRecord.id })
        #expect(conflict.vaultId == personal.id)
        #expect(conflict.title == "My Unsynced Edit (conflict copy)")
    }

    @Test func refusedForbiddenPushOnPrivateVaultDoesNotLeakConflictCopyToPlaintextHomeVault() async throws {
        let privateShared = Vault(
            id: "v-priv-shared",
            name: "Private Shared",
            owner_id: "u2",
            lock: .pin,
            ai_access: .off,
            created_at: 2,
            pin: nil,
            hidden: false,
            role: .editor,
            members: 2
        )
        let serverRecord = CardRecord(
            id: "c-priv",
            vault_id: privateShared.id,
            updated_at: 2_000,
            deleted: false,
            seq: 5,
            payload: #"{"type":"note","title":"Canonical Secret","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Canonical"}]}]},"tags":[]}"#
        )
        let repo = try await makeRepo()
        await repo.setMainVault(personal.id)
        _ = try await repo.applyAccess(vaults: [personal, privateShared], shared: [])
        try await repo.applyRemote([serverRecord])
        _ = try await repo.update(serverRecord.id) { $0.title = "Sensitive Local Draft" }

        let server = RefusingSyncServer(serverCard: serverRecord, vaults: [personal, privateShared])
        let engine = SyncEngine(repo: repo, api: server)
        await engine.sync()

        // Must NOT leak sensitive draft to unprotected personal home vault and must preserve local edit.
        let all = try await repo.allCards()
        #expect(all.count == 1)
        #expect(all.first?.vaultId == privateShared.id)
        #expect(all.first?.title == "Sensitive Local Draft")
    }

    @Test func keyringForgetIfUnchangedRespectsKeyVersion() {
        let keyring = Keyring()
        let k1 = SymmetricKey(size: .bits256)
        let k2 = SymmetricKey(size: .bits256)

        keyring.set("v1", key: k1)
        let v1 = keyring.keyVersion("v1")
        #expect(v1 > 0)

        // Re-unlocking replaces key and bumps version.
        keyring.set("v1", key: k2)
        let v2 = keyring.keyVersion("v1")
        #expect(v2 > v1)

        // Stale forget for v1 must NOT wipe the newer key v2.
        keyring.forgetIfUnchanged("v1", version: v1)
        #expect(keyring.key("v1") != nil)

        // Matching version forgets cleanly.
        keyring.forgetIfUnchanged("v1", version: v2)
        #expect(keyring.key("v1") == nil)
    }

    @Test func settingsChangesDescribeRedactsLockedSpace() {
        let change = SettingsChange(
            id: "sc-1",
            at: 1_000,
            scope: "vault",
            vault_id: "v-secret",
            vault_name: "Secret Name",
            user_id: "u1",
            actor_id: "u1",
            actor_name: "Alice",
            via: nil,
            field: "name",
            before: .string("Old Secret"),
            after: .string("New Secret")
        )
        let unlocked = SettingsChanges.describe(change, locked: false)
        #expect(unlocked.what == "Renamed the space")
        #expect(unlocked.from == "Old Secret")
        #expect(unlocked.to == "New Secret")

        let locked = SettingsChanges.describe(change, locked: true)
        #expect(locked.what == "Changed a space setting")
        #expect(locked.from == nil)
        #expect(locked.to == nil)
    }

    @Test func multiStepOfflineEditStormResolvesConflictAndPreservesDisjointAndNewEntries() async throws {
        let server = FakeServer()
        let clockA = Clock()
        clockA.now = 1_000
        let clockB = Clock()
        clockB.now = 5_000
        clockB.ids = 100
        let a = try await makeRepo(clockA)
        let b = try await makeRepo(clockB)
        let syncA = SyncEngine(repo: a, api: server)
        let syncB = SyncEngine(repo: b, api: server)

        // Seed 4 shared online entries on A and replicate to B.
        let shared = try await a.createNote(title: "Shared Base")
        let onlyA = try await a.createNote(title: "Only A v1")
        let onlyB = try await a.createNote(title: "Only B v1")
        let toTrash = try await a.createNote(title: "Trash Me Offline")
        await syncA.sync()
        await syncB.sync()
        #expect(try await b.allCards().filter { !$0.deleted }.count == 4)

        // Drop connectivity and run diverging edits + disjoint edits + trash + new creations on both devices.
        await server.setReachable(false)
        _ = try await a.update(shared.id) { $0.title = "Shared A" }
        _ = try await a.update(onlyA.id) { $0.title = "Only A v2" }
        _ = try await a.createNote(title: "New Offline A")

        _ = try await b.update(shared.id) { $0.title = "Shared B" }
        _ = try await b.update(onlyB.id) { $0.title = "Only B v2" }
        try await b.setDeleted(toTrash.id, true)
        _ = try await b.createNote(title: "New Offline B")

        await syncA.sync()
        await syncB.sync()
        #expect(syncA.state == .offline && syncA.pending == 3)
        #expect(syncB.state == .offline && syncB.pending == 4)

        // Restore connectivity and converge both devices.
        await server.setReachable(true)
        await syncA.sync()
        await syncB.sync()
        await syncA.sync()
        await syncB.sync()

        #expect(syncA.state == .idle && syncA.pending == 0)
        #expect(syncB.state == .idle && syncB.pending == 0)

        let expectedTitles = ["New Offline A", "New Offline B", "Only A v2", "Only B v2", "Shared A (conflict copy)", "Shared B"]
        let titlesA = try await a.allCards().filter { !$0.deleted }.map(\.title).sorted()
        let titlesB = try await b.allCards().filter { !$0.deleted }.map(\.title).sorted()
        #expect(titlesA == expectedTitles)
        #expect(titlesB == expectedTitles)
        #expect(try await a.card(toTrash.id)?.deleted == true)
        #expect(try await b.card(toTrash.id)?.deleted == true)
    }

    @Test func offlineEncryptedQueueSurvivesRepeatedLockUnlockAndSyncsToSecondDevice() async throws {
        let server = FakeServer()
        let key = SymmetricKey(size: .bits256)
        let encVault = Vault(
            id: "v-e2ee-cycle",
            name: "Journal Vault",
            owner_id: "u1",
            lock: .pin,
            ai_access: .off,
            created_at: 2,
            pin: nil,
            hidden: false,
            encryption: ["version": 1]
        )
        await server.setVaults([personal, encVault])

        let a = try await makeRepo()
        let b = try await makeRepo()
        _ = try await a.applyAccess(vaults: [personal, encVault], shared: [])
        _ = try await b.applyAccess(vaults: [personal, encVault], shared: [])
        let syncA = SyncEngine(repo: a, api: server)
        let syncB = SyncEngine(repo: b, api: server)

        // Go offline and perform multiple lock/re-unlock cycles while queueing encrypted writes.
        await server.setReachable(false)
        a.keyring.set(encVault.id, key: key)
        let first = try await a.createNote(title: "Secret Draft 1", vaultId: encVault.id)

        // Cycle 1: lock before syncing -> record stays sealed and pushable as e1: ciphertext.
        a.keyring.forget(encVault.id)
        #expect(try await a.card(first.id)?.sealed == true)
        await syncA.sync()
        #expect(syncA.state == .offline && syncA.pending == 1)

        // Cycle 2: re-unlock, edit first note, create second note, then lock again while still offline.
        a.keyring.set(encVault.id, key: key)
        #expect(try await a.card(first.id)?.title == "Secret Draft 1")
        _ = try await a.update(first.id) { $0.title = "Secret Draft 1 Revised" }
        let second = try await a.createNote(title: "Secret Draft 2", vaultId: encVault.id)
        a.keyring.forget(encVault.id)

        let queued = try await a.pushable()
        #expect(queued.count == 2)
        #expect(queued.allSatisfy { VaultCrypto.isEncrypted($0.payload) })

        // Reconnect while vault is STILL locked on A -> ciphertext still pushes cleanly and decrypts on B!
        await server.setReachable(true)
        await syncA.sync()
        #expect(syncA.state == .idle && syncA.pending == 0)

        let wireRecords = await server.records
        #expect(wireRecords.count == 2)
        #expect(wireRecords.values.allSatisfy { VaultCrypto.isEncrypted($0.payload) })

        b.keyring.set(encVault.id, key: key)
        await syncB.sync()
        #expect(try await b.card(first.id)?.title == "Secret Draft 1 Revised")
        #expect(try await b.card(second.id)?.title == "Secret Draft 2")
    }

    @Test func serverWonConflictDuringOfflineQueuePreservesBothVersionsAndClearsPending() async throws {
        let server = FakeServer()
        let clockA = Clock()
        clockA.now = 1_000
        let clockB = Clock()
        clockB.now = 10_000
        let a = try await makeRepo(clockA)
        let b = try await makeRepo(clockB)
        let syncA = SyncEngine(repo: a, api: server)
        let syncB = SyncEngine(repo: b, api: server)

        let base = try await a.createNote(title: "Original")
        await syncA.sync()
        await syncB.sync()

        // Device B wins on the server with a newer timestamp while Device A edits offline + adds a todo.
        _ = try await b.update(base.id) { $0.title = "Server Winner From B" }
        await syncB.sync()

        await server.setReachable(false)
        _ = try await a.update(base.id) { $0.title = "Stale Offline Edit A" }
        let offlineTodo = try await a.createTodo(title: "Queued Offline Todo")
        await syncA.sync()
        #expect(syncA.state == .offline && syncA.pending == 2)

        // Device A reconnects: server returns serverWon for `base` and ok for `offlineTodo`,
        // then A pushes the rescued conflict copy cleanly.
        await server.setReachable(true)
        await syncA.sync()
        #expect(syncA.state == .idle && syncA.pending == 0)

        let titlesA = try await a.allCards().filter { !$0.deleted }.map(\.title).sorted()
        #expect(titlesA == ["Queued Offline Todo", "Server Winner From B", "Stale Offline Edit A (conflict copy)"])
        #expect(try await a.card(offlineTodo.id)?.title == "Queued Offline Todo")

        // Device B pulls and receives both the rescued conflict copy and the offline todo.
        await syncB.sync()
        let titlesB = try await b.allCards().filter { !$0.deleted }.map(\.title).sorted()
        #expect(titlesB == titlesA)
    }

    @Test func indexedCardSearchMatchesExactPrefixCjkAndFuzzyAtScale() {
        var cards: [Card] = []
        cards.reserveCapacity(2_504)
        for i in 0..<2_500 {
            cards.append(Card(
                id: "bulk-\(i)",
                vaultId: "v1",
                updatedAt: Int64(1_000 + i),
                deleted: false,
                seq: Int64(i + 1),
                payload: [
                    "type": "note",
                    "title": .string("Daily log \(i)"),
                    "content": Doc.fromText("Routine status note number \(i)"),
                    "tags": .array([]),
                    "createdAt": .int(Int64(1_000 + i)),
                ]
            ))
        }
        cards.append(Card(
            id: "title-match",
            vaultId: "v1",
            updatedAt: 9_001,
            deleted: false,
            seq: 2_501,
            payload: [
                "type": "note",
                "title": "Architecture blueprint",
                "content": Doc.fromText("Detailed system overview"),
                "tags": .array([]),
                "createdAt": 9_001,
            ]
        ))
        cards.append(Card(
            id: "body-match",
            vaultId: "v1",
            updatedAt: 9_002,
            deleted: false,
            seq: 2_502,
            payload: [
                "type": "note",
                "title": "Misc memo",
                "content": Doc.fromText("Review architecture diagram with team"),
                "tags": .array([]),
                "createdAt": 9_002,
            ]
        ))
        cards.append(Card(
            id: "cjk-match",
            vaultId: "v1",
            updatedAt: 9_003,
            deleted: false,
            seq: 2_503,
            payload: [
                "type": "note",
                "title": "東京旅行",
                "content": Doc.fromText("桜公園で散歩する"),
                "tags": .array([]),
                "createdAt": 9_003,
            ]
        ))

        let search = CardSearch(CardIndex(cards))

        // Exact + title boost > body boost
        let exact = search.search("architecture")
        #expect(exact.map(\.card.id) == ["title-match", "body-match"])

        // Prefix search
        let prefix = search.search("archit")
        #expect(prefix.map(\.card.id) == ["title-match", "body-match"])

        // 1-typo fuzzy search via length-bucketed vocabulary
        let fuzzy = search.search("architcture")
        #expect(Set(fuzzy.map(\.card.id)) == Set(["title-match", "body-match"]))

        // CJK search
        let cjk = search.search("桜公園")
        #expect(cjk.map(\.card.id) == ["cjk-match"])
    }

    @Test func repositoryCachesUnlockedEncryptedPayloadsAndPurgesOnLock() async throws {
        let key = SymmetricKey(size: .bits256)
        let encVault = Vault(
            id: "v-e2ee-cache",
            name: "Private Vault",
            owner_id: "u1",
            lock: .pin,
            ai_access: .off,
            created_at: 2,
            pin: nil,
            hidden: false,
            encryption: ["v": 1]
        )
        let clock = Clock()
        clock.now = 1_000
        let repo = try await makeRepo(clock)
        try await repo.putVaults([encVault])
        repo.keyring.set(encVault.id, key: key)

        for i in 0..<25 {
            _ = try await repo.createNote(title: "Secret \(i)", vaultId: encVault.id)
        }
        let first = try await repo.allCards().filter { $0.vaultId == encVault.id }
        #expect(first.count == 25)
        #expect(first.allSatisfy { !$0.sealed })
        #expect(await repo.decryptedCacheCount() == 25)

        // Second read reuses cached decrypted payloads cleanly.
        let second = try await repo.allCards().filter { $0.vaultId == encVault.id }
        #expect(second.count == 25 && second.allSatisfy { !$0.sealed })

        // Locking forgets key and purges decrypted cache so zero plaintext lingers.
        repo.keyring.forget(encVault.id)
        await repo.purgeDecryptedCache(for: [encVault.id])
        #expect(await repo.decryptedCacheCount() == 0)

        let sealed = try await repo.allCards().filter { $0.vaultId == encVault.id }
        #expect(sealed.count == 25 && sealed.allSatisfy(\.sealed))
    }

    @Test func syncEngineCancelStopsScheduledSyncAndReleasesReference() async throws {
        let server = FakeServer()
        let clock = Clock()
        let repo = try await makeRepo(clock)
        _ = try await repo.createNote(title: "Pending before cancel")

        weak var weakEngine: SyncEngine?
        do {
            let engine = SyncEngine(repo: repo, api: server)
            weakEngine = engine
            engine.schedule(after: 0.05)
            engine.cancel()
        }
        try await Task.sleep(for: .milliseconds(120))
        #expect(weakEngine == nil)
        #expect(await server.records.isEmpty)
    }

    @Test func markdownImportFilesFromZipResistsMalformedAndZipBombArchives() {
        // Malformed EOCD + truncated central directory with huge nameLength must never trap.
        var bad = Data([0x50, 0x4b, 0x01, 0x02])
        bad.append(Data(repeating: 0, count: 24))
        bad.append(contentsOf: [0xFF, 0xFF]) // nameLength = 65535
        bad.append(Data(repeating: 0, count: 16))
        // EOCD pointing at offset 0
        bad.append(contentsOf: [0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 1, 0, 1, 0, 46, 0, 0, 0, 0, 0, 0, 0, 0, 0])
        #expect(MarkdownImport.filesFromZip(bad).isEmpty)

        // Direct inflate guards empty input and oversized uncompressed target cleanly (no force-unwrap crash or 4GB alloc).
        #expect(MarkdownImport.inflate(Data(), size: 16) == nil)
        #expect(MarkdownImport.inflate(Data([1, 2, 3]), size: MarkdownImport.maxZipEntryBytes + 1) == nil)
        #expect(MarkdownImport.inflate(Data(), size: 0) == Data())
    }

    @Test func importBackupProtectsLockedEncryptedAndWithheldVaultsFromIdCollision() async throws {
        let key = SymmetricKey(size: .bits256)
        let encVault = Vault(
            id: "v-e2ee-protect",
            name: "Secret",
            owner_id: "u1",
            lock: .pin,
            ai_access: .off,
            created_at: 2,
            pin: nil,
            hidden: false,
            encryption: ["v": 1]
        )
        let withheldVault = Vault(
            id: "v-withheld",
            name: "Withheld",
            owner_id: "u2",
            lock: .none,
            ai_access: .off,
            created_at: 3,
            pin: nil,
            hidden: false,
            role: .editor,
            withheld: true
        )
        let repo = try await makeRepo()
        try await repo.putVaults([personal, encVault, withheldVault])
        repo.keyring.set(encVault.id, key: key)
        let secretCard = try await repo.createNote(id: "shared-id", title: "Original Secret", vaultId: encVault.id)
        repo.keyring.forget(encVault.id) // Vault is now locked/sealed.

        // Backup tries to overwrite `shared-id` with a newer timestamp targeting the unlocked `personal` vault.
        let colliding = Card(
            id: secretCard.id,
            vaultId: personal.id,
            updatedAt: secretCard.updatedAt + 10_000,
            deleted: false,
            seq: 0,
            payload: ["type": "note", "title": "Tampered", "content": Doc.empty, "tags": [], "createdAt": .int(100)]
        )
        // Backup card targeting withheld vault must be remapped to unlocked writable personal vault, never written to withheld.
        let remapped = Card(
            id: "remapped-1",
            vaultId: withheldVault.id,
            updatedAt: 5_000,
            deleted: false,
            seq: 0,
            payload: ["type": "note", "title": "Rescued", "content": Doc.empty, "tags": [], "createdAt": .int(100)]
        )
        let res = try await repo.importBackup([colliding, remapped], locked: [encVault.id])
        #expect(res.skipped == 1)
        #expect(res.added == 1)
        #expect(res.updated == 0)

        // Locked secret card must remain untouched and still belong to `encVault`.
        repo.keyring.set(encVault.id, key: key)
        let stillSecret = try #require(try await repo.card(secretCard.id))
        #expect(stillSecret.vaultId == encVault.id)
        #expect(stillSecret.title == "Original Secret")

        // Remapped card landed safely in unlocked writable `personal`.
        let rescued = try #require(try await repo.card("remapped-1"))
        #expect(rescued.vaultId == personal.id)
    }

    @Test func backupMarkdownFilesExcludesViewOnceExpiredAndUnlistedVaults() {
        let now: Int64 = 10_000_000
        let disappearingVault = Vault(
            id: "v-disappear",
            name: "Ephemeral",
            owner_id: "u1",
            lock: .none,
            ai_access: .off,
            created_at: 1,
            pin: nil,
            hidden: false,
            chat: Vault.ChatSettings(autoDeleteSeconds: 60)
        )
        let keepCard = Card(
            id: "c-keep", vaultId: disappearingVault.id, updatedAt: now, deleted: false, seq: 1,
            payload: ["type": "note", "title": "Fresh", "content": Doc.fromText("ok"), "tags": [], "createdAt": .int(now - 10_000)]
        )
        let expiredCard = Card(
            id: "c-expired", vaultId: disappearingVault.id, updatedAt: now - 120_000, deleted: false, seq: 2,
            payload: ["type": "note", "title": "Expired", "content": Doc.fromText("gone"), "tags": [], "createdAt": .int(now - 120_000)]
        )
        let viewOnceCard = Card(
            id: "c-vo", vaultId: disappearingVault.id, updatedAt: now, deleted: false, seq: 3,
            payload: ["type": "note", "title": "Secret VO", "content": Doc.fromText("secret"), "tags": [], "createdAt": .int(now), "viewOnce": true]
        )
        let foreignCard = Card(
            id: "c-foreign", vaultId: "v-other", updatedAt: now, deleted: false, seq: 4,
            payload: ["type": "note", "title": "Foreign", "content": Doc.fromText("nope"), "tags": [], "createdAt": .int(now)]
        )

        let files = Backup.markdownFiles(
            CardIndex([keepCard, expiredCard, viewOnceCard, foreignCard]),
            vaults: [disappearingVault.id: disappearingVault],
            now: now
        )
        #expect(files.count == 1)
        #expect(files[0].text.contains("Fresh"))
    }

    @Test func mediaMetaAndGazetteerResistExtremeMalformedNumbersAndCoordinates() {
        let malformedAttrs: JSONValue = .object([
            "width": .double(1e20),
            "height": .double(1e20),
            "camera": .object([
                "f": .double(1e20),
                "exposure": .double(1e-20),
                "iso": .double(1e20),
                "focal": .double(1e20),
                "focal35": .double(1e20),
            ]),
            "place": .object(["lat": .double(1e20), "lng": .double(-1e20)]),
            "edit": .object(["brightness": .double(1e20), "contrast": .double(-1e20), "rotate": .double(1e20)]),
        ])
        let facts = Doc.photoFacts(malformedAttrs)
        #expect(facts.width == nil && facts.height == nil)
        #expect(facts.place == nil)
        #expect(PhotoInfo.exposureLabel(1e-20).isEmpty)
        #expect(!PhotoInfo.exposureLabel(1e20).isEmpty)
        #expect(PhotoInfo.megapixels(width: 4_000_000_000, height: 4_000_000_000).hasSuffix("MP"))
        _ = PhotoInfo.exposureLine(PhotoCamera(f: 1e20, exposure: 1e-20, iso: nil, focal: 1e20, focal35: 50))
        _ = PhotoStacks.topPickScore(PhotoFacts(width: 4_000_000_000, height: 4_000_000_000))

        // Out-of-range coordinates must never trap Gazetteer or PhotoMemories.
        let gaz = Gazetteer("Tokyo\tJP\t35.6762\t139.6503\nBogus\tXX\t1e20\t1e20\n")
        #expect(gaz.towns.count == 1)
        #expect(gaz.nearest(PhotoPlace(lat: 1e20, lng: 1e20)) == nil)
        #expect(gaz.city(PhotoPlace(lat: Double.nan, lng: 0)) == nil)
        let badPoints = (0..<8).map { _ in PhotoPlace(lat: 1e20, lng: -1e20) }
        #expect(PhotoMemories.estimateHome(badPoints) == nil)
    }

    @Test func markdownImportEntriesAlignedPreservesIndicesAcrossSkippedTagAndBlankFiles() {
        let files: [(name: String, text: String)] = [
            ("tags/work.md", "---\ntype: tag\ntitle: Work\n---\n"),
            ("notes/media-only.md", ""),
            ("todos/ship.md", "---\ntype: todo\ntitle: Ship release\ntags: [Work]\ndue: 2026-12-30\nstatus: open\n---\nBody text\n"),
        ]
        let aligned = MarkdownImport.entriesAligned(files, today: "2026-12-23")
        #expect(aligned.count == 3)
        #expect(aligned[0] == .skippedTag)
        #expect(aligned[1] == .skippedBlank)
        if case .entry(let todo) = aligned[2] {
            #expect(todo.kind == .todo)
            #expect(todo.title == "Ship release")
            #expect(todo.tags == ["Work"])
            #expect(todo.due == "2026-12-30")
        } else {
            Issue.record("Expected aligned[2] to be .entry")
        }
    }
}
