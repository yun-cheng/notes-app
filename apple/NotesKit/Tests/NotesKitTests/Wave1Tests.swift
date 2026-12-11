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

    @Test func telegramChatSettingsCodableRoundTrip() throws {
        let meta = Vault.TelegramMeta(chat: "-10042", me: "user7", saved: nil, personal: false)
        let settings = Vault.ChatSettings(description: "Friends", telegram: meta)
        let data = try JSONEncoder().encode(settings)
        let decoded = try JSONDecoder().decode(Vault.ChatSettings.self, from: data)
        #expect(decoded == settings)
        #expect(settings.normalized?.telegram == meta)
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
        card.editedAt = 5000
        #expect(card.editedAt == 5000)

        let src = TelegramSource(chat: "100", id: 55, coming: TelegramComing(kind: "photo", look: nil, width: 800, height: 600, thumb: "data:image/jpeg;base64,abc"))
        card.telegram = src
        #expect(card.telegram == src)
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

    @Test func dropPendingVaultOpsRemovesDeletedSpace() async throws {
        let repo = try Repository(path: ":memory:")
        let v = try await repo.createVaultLocal(ownerId: "u1", changes: VaultChanges(name: "Temp"))
        #expect(try await repo.pendingVaultOps().contains { $0.id == v.id })
        try await repo.dropPendingVaultOps(for: v.id)
        #expect(try await repo.pendingVaultOps().isEmpty)
    }
}
