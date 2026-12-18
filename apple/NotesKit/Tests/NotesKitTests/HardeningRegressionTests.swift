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
}
