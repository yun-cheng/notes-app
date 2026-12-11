import Foundation
import Testing

@testable import NotesKit

@Suite struct Wave1Tests {
    private func makeVault(
        id: String = "v1",
        ownerId: String = "u1",
        members: Int? = 1,
        chat: Vault.ChatSettings? = nil
    ) -> Vault {
        Vault(
            id: id,
            name: "Space",
            owner_id: ownerId,
            lock: .none,
            ai_access: .off,
            created_at: 1000,
            pin: nil,
            hidden: false,
            role: .owner,
            members: members,
            encryption: nil,
            waiting: nil,
            members_need_pin: nil,
            withheld: nil,
            ai_access_override: nil,
            notify: nil,
            chat: chat,
            pinned_at: nil
        )
    }

    @Test func builtInVaultDetection() {
        for prefix in ["vault-", "notes-", "diary-", "reports-"] {
            #expect(makeVault(id: "\(prefix)u1", ownerId: "u1").isBuiltIn)
        }
        #expect(!makeVault(id: "vault-u2", ownerId: "u1").isBuiltIn)
        #expect(!makeVault(id: "custom-1", ownerId: "u1").isBuiltIn)
    }

    @Test func chatAndOneOnOneRules() {
        let solo = makeVault(members: 1)
        #expect(!solo.isChatSpace)
        #expect(!solo.isOneOnOne(others: 0))

        let pair = makeVault(members: 2)
        #expect(pair.isChatSpace)
        #expect(pair.isOneOnOne(others: 1))
        #expect(!pair.isOneOnOne(others: 2))

        let group = makeVault(members: 4)
        #expect(group.isChatSpace)
        #expect(!group.isOneOnOne(others: 1))

        let tgSaved = makeVault(chat: Vault.ChatSettings(telegram: .init(chat: "42", me: "user42", saved: true)))
        #expect(tgSaved.isSavedMessages)
        #expect(tgSaved.isChatSpace)
        #expect(!tgSaved.isOneOnOne(others: 0))

        let tgSavedLegacy = makeVault(chat: Vault.ChatSettings(telegram: .init(chat: "99", me: "user99")))
        #expect(tgSavedLegacy.isSavedMessages)

        let tgPerson = makeVault(chat: Vault.ChatSettings(telegram: .init(chat: "123", personal: true)))
        #expect(tgPerson.isChatSpace)
        #expect(tgPerson.isOneOnOne(others: 3))

        let tgGroup = makeVault(chat: Vault.ChatSettings(telegram: .init(chat: "-100123", personal: false)))
        #expect(tgGroup.isChatSpace)
        #expect(!tgGroup.isOneOnOne(others: 1))
    }

    @Test func chatSettingsAndTelegramNormalization() {
        #expect(Vault.TelegramMeta(chat: "42", saved: false).saved == nil)
        #expect(Vault.TelegramMeta(chat: "42", saved: true).saved == true)

        let empty = Vault.ChatSettings(description: "   ", defaultLayout: "list", onlyAdminsPost: false, slowModeSeconds: 0)
        #expect(empty.normalized == nil)

        let meta = Vault.TelegramMeta(chat: "-10042", me: "user7", saved: nil, personal: false)
        let telegramOnly = Vault.ChatSettings(telegram: meta)
        #expect(telegramOnly.normalized?.telegram == meta)
    }

    @Test func cardTelegramAndServiceFields() {
        var card = Card(id: "c1", vaultId: "v1", updatedAt: 100, deleted: false, seq: 0, payload: ["type": "note", "title": "", "content": Doc.empty, "tags": []])
        #expect(!card.isService)
        #expect(card.serviceKind == nil)

        card.serviceKind = .pinned
        #expect(card.isService)
        #expect(card.serviceKind == .pinned)

        card.serviceKind = nil
        card.setServiceFlag(true)
        #expect(card.isService)
        #expect(card.serviceKind == nil)

        card.forwardedFrom = "  Alice  "
        #expect(card.forwardedFrom == "Alice")
        card.forwardedFrom = "   "
        #expect(card.forwardedFrom == nil)
        #expect(card.payload["forwardedFrom"] == nil)

        let src = TelegramSource(chat: "100", id: 55, coming: TelegramComing(kind: "photo", look: nil, width: 800, height: 600, thumb: "data:image/jpeg;base64,abc"))
        card.telegram = src
        #expect(card.telegram == src)
        #expect(TelegramSource(["chat": "", "id": 55]) == nil)
    }

    @Test func settingsChangeSpaceDeletedLabel() {
        let change = SettingsChange(
            id: "s1", at: 1000, scope: "account", vault_id: "v1", vault_name: "Trip",
            user_id: "u1", actor_id: "u1", actor_name: "Me", via: nil,
            field: "space_deleted", before: .string("Trip"), after: nil
        )
        let desc = SettingsChanges.describe(change)
        #expect(desc.what == "Deleted a space")
        #expect(desc.from == "Trip")
    }

    @Test func telegramFolderHelper() {
        let created = ChatFolder.withTelegramFolder([], adding: ["v1", "v2", "v1"])
        #expect(created.count == 1)
        #expect(created[0].id == "telegram")
        #expect(created[0].name == "Telegram")
        #expect(created[0].vaultIds == ["v1", "v2"])

        let updated = ChatFolder.withTelegramFolder(created, adding: ["v2", "v3"])
        #expect(updated.count == 1)
        #expect(updated[0].vaultIds == ["v1", "v2", "v3"])

        // Found by id, so a renamed one is still the Telegram folder; one only named so isn't.
        let renamed = [ChatFolder(id: "f1", name: "Telegram", vaultIds: []), ChatFolder(id: "telegram", name: "TG", vaultIds: ["v1"])]
        let intoRenamed = ChatFolder.withTelegramFolder(renamed, adding: ["v2"])
        #expect(intoRenamed.count == 2)
        #expect(intoRenamed[0].vaultIds.isEmpty)
        #expect(intoRenamed[1].vaultIds == ["v1", "v2"])

        // No new folder past 20, and no more spaces in one past 200.
        let full = (0..<20).map { ChatFolder(id: "f\($0)", name: "F\($0)", vaultIds: []) }
        #expect(ChatFolder.withTelegramFolder(full, adding: ["v1"]) == full)
        let packed = [ChatFolder(id: "telegram", name: "Telegram", vaultIds: (0..<200).map { "s\($0)" })]
        #expect(ChatFolder.withTelegramFolder(packed, adding: ["v1"]) == packed)
    }

    @Test func dropPendingVaultOpsOnlyRemovesTargetSpace() async throws {
        let repo = try Repository(path: ":memory:")
        let kept = try await repo.createVaultLocal(ownerId: "u1", changes: VaultChanges(name: "Keep"))
        let dropped = try await repo.createVaultLocal(ownerId: "u1", changes: VaultChanges(name: "Temp"))
        try await repo.dropPendingVaultOps(for: dropped.id)
        #expect(try await repo.pendingVaultOps().compactMap(\.id) == [kept.id])
    }

    @Test func repositoryIsKeptTracksLiveTrashedAndDroppedCards() async throws {
        let repo = try Repository(path: ":memory:")
        let v = try await repo.createVaultLocal(ownerId: "u1", changes: VaultChanges(name: "Space"))

        // Before `allCards()` populates `recordMirror` (reads directly from SQLite).
        #expect(try await repo.isKept("missing") == false)
        let note = try await repo.createNote(title: "Hello", vaultId: v.id)
        #expect(try await repo.isKept(note.id))

        // After `allCards()` populates `recordMirror`.
        _ = try await repo.allCards()
        #expect(try await repo.isKept(note.id))
        try await repo.setDeleted(note.id, true)
        #expect(try await repo.isKept(note.id) == false)
        try await repo.setDeleted(note.id, false)
        #expect(try await repo.isKept(note.id))
        try await repo.dropCards([note.id])
        #expect(try await repo.isKept(note.id) == false)
    }

    @Test func deleteVaultLocalPurgesCardsChangesAndPendingOps() async throws {
        let repo = try Repository(path: ":memory:")
        let keep = try await repo.createVaultLocal(ownerId: "u1", changes: VaultChanges(name: "Keep"))
        let doomed = try await repo.createVaultLocal(ownerId: "u1", changes: VaultChanges(name: "Doomed"))

        let keepNote = try await repo.createNote(title: "Stay", vaultId: keep.id)
        let doomedNote = try await repo.createNote(title: "Gone", vaultId: doomed.id)
        let movedNote = try await repo.createNote(title: "Moved out", vaultId: doomed.id)
        try await repo.move(movedNote.id, toVault: keep.id)

        // Populate mirror and parsed cache before deletion.
        _ = try await repo.allCards()
        try await repo.deleteVaultLocal(doomed.id)

        #expect(try await repo.vaults().map(\.id) == [keep.id])
        #expect(try await repo.pendingVaultOps().compactMap(\.id) == [keep.id])
        #expect(try await repo.isKept(doomedNote.id) == false)
        #expect(try await repo.card(doomedNote.id) == nil)
        #expect(Set(try await repo.allCards().map(\.id)) == Set([keepNote.id, movedNote.id]))
        // Change log drops doomed cards and any move entries whose `beforeVault` or `after.vaultId` was the deleted vault.
        #expect(try await repo.changes().map(\.change.cardId) == [keepNote.id])
    }

    @Test func notifyFlagControlsChangeHandler() async throws {
        final class Counter: @unchecked Sendable {
            private let lock = NSLock()
            private var count = 0
            func increment() { lock.withLock { count += 1 } }
            var value: Int { lock.withLock { count } }
        }

        let repo = try Repository(path: ":memory:")
        let v = try await repo.createVaultLocal(ownerId: "u1", changes: VaultChanges(name: "Space"))
        let notifications = Counter()
        await repo.onChange { notifications.increment() }

        let note = try await repo.createNote(title: "Quiet", vaultId: v.id, undoable: false, notify: false)
        _ = try await repo.createTag(title: "QuietTag", vaultId: v.id, undoable: false, notify: false)
        _ = try await repo.update(note.id, group: repo.action(), undoable: false, notify: false) { $0.title = "Still quiet" }
        #expect(notifications.value == 0)
        #expect(try await repo.changes().isEmpty)
        #expect(try await repo.card(note.id)?.title == "Still quiet")

        _ = try await repo.update(note.id, notify: true) { $0.title = "Loud" }
        _ = try await repo.createNote(title: "Loud note", vaultId: v.id, notify: true)
        _ = try await repo.createTag(title: "LoudTag", vaultId: v.id, notify: true)
        #expect(notifications.value == 3)
        #expect(try await repo.changes().count == 3)
    }
}
