import Foundation
import Testing

@testable import NotesKit

@Suite struct PrivacyTiersTests {
    private let encryption: JSONValue = .object(["kdf": .string("argon2id")])
    private let pinHash: JSONValue = .string("hash")

    private func sampleVault(
        lock: Vault.Lock = .none,
        encrypted: Bool = false,
        role: Vault.Role = .owner,
        aiAccess: Vault.AIAccess = .off,
        cloudTranslate: Bool? = nil,
        photoOcr: Bool? = nil,
        aiTempAccess: Vault.AIAccess? = nil,
        aiAccessUntil: Int64? = nil
    ) -> Vault {
        Vault(
            id: "v1",
            name: "Space",
            owner_id: "u1",
            lock: lock,
            ai_access: aiAccess,
            created_at: 1,
            pin: nil,
            hidden: false,
            role: role,
            encryption: encrypted ? encryption : nil,
            ai_temp_access: aiTempAccess,
            ai_access_until: aiAccessUntil,
            cloud_translate: cloudTranslate,
            photo_ocr: photoOcr
        )
    }

    @Test func privacyTierAndCloudToggles() {
        #expect(sampleVault().privacyTier == .standard)
        #expect(sampleVault(lock: .pin).privacyTier == .locked)
        #expect(sampleVault(lock: .pin, encrypted: true).privacyTier == .encrypted)

        #expect(sampleVault(lock: .pin).allowsCloudTranslate)
        #expect(sampleVault(lock: .pin).allowsPhotoOcr)
        let lockedOff = sampleVault(lock: .pin, cloudTranslate: false, photoOcr: false)
        #expect(!lockedOff.allowsCloudTranslate)
        #expect(!lockedOff.allowsPhotoOcr)
        let encrypted = sampleVault(lock: .pin, encrypted: true, cloudTranslate: true, photoOcr: true)
        #expect(!encrypted.allowsCloudTranslate)
        #expect(!encrypted.allowsPhotoOcr)
    }

    @Test func tierCopyMatchesTheWeb() {
        #expect(PrivacyTier.locked.loses.contains("Server can still read notes (trusts server admin)"))
        #expect(PrivacyTier.encrypted.loses.last == PrivacyTiers.encryptedSharedLoss)
        #expect(PrivacyTiers.hiddenSpaceLoses.last == "Exits back to home immediately when locked")
    }

    @Test func aiSessionIsActiveThenEndingThenGone() {
        let now: Int64 = 1_000_000
        let grace = PrivacyTiers.aiSessionGraceMs
        let v = sampleVault(lock: .pin, aiTempAccess: .read, aiAccessUntil: now + 95_000)

        #expect(v.aiSession(nowMs: now) == AiSession(access: .read, until: now + 95_000, ending: false, remainingMs: 95_000))
        let ending = v.aiSession(nowMs: now + 95_000)
        #expect(ending?.ending == true)
        #expect(ending?.remainingMs == 0)
        #expect(ending?.timeWords == "Ending…")
        #expect(v.aiSession(nowMs: now + 95_000 + grace - 1)?.ending == true)
        #expect(v.aiSession(nowMs: now + 95_000 + grace) == nil)

        #expect(sampleVault(lock: .pin, encrypted: true, aiTempAccess: .read, aiAccessUntil: now + 60_000).aiSession(nowMs: now) == nil)
        #expect(sampleVault(role: .editor, aiTempAccess: .read, aiAccessUntil: now + 60_000).aiSession(nowMs: now) == nil)
        #expect(sampleVault(aiTempAccess: .off, aiAccessUntil: now + 60_000).aiSession(nowMs: now) == nil)
        #expect(sampleVault(aiTempAccess: .read).aiSession(nowMs: now) == nil)
    }

    @Test func theCountdownTicksEachSecondThenOnceAtTheEndThenStops() {
        let until: Int64 = 100_000
        let grace = PrivacyTiers.aiSessionGraceMs
        #expect(PrivacyTiers.nextTick(untils: [until], nowMs: until - 5_000) == 1_000)
        #expect(PrivacyTiers.nextTick(untils: [until], nowMs: until - 4_500) == 500)
        #expect(PrivacyTiers.nextTick(untils: [until], nowMs: until) == grace)
        #expect(PrivacyTiers.nextTick(untils: [until], nowMs: until + grace) == nil)
        #expect(PrivacyTiers.nextTick(untils: [], nowMs: until) == nil)
        // Each second to the end, then once when it's gone, then nothing: a finite schedule.
        #expect(PrivacyTiers.ticks(untils: [until], from: until - 3_000) == [until - 3_000, until - 2_000, until - 1_000, until, until + grace])
        #expect(PrivacyTiers.ticks(untils: [], from: until) == [until])
    }

    @Test func formatCountdownEdgeCases() {
        #expect(PrivacyTiers.formatCountdown(0) == "0:00")
        #expect(PrivacyTiers.formatCountdown(-500) == "0:00")
        #expect(PrivacyTiers.formatCountdown(1) == "0:01")
        #expect(PrivacyTiers.formatCountdown(95_000) == "1:35")
        #expect(PrivacyTiers.formatCountdown(900_000) == "15:00")
    }

    @Test func timedAiIsOfferedOnlyWhereItAddsAccess() {
        #expect(sampleVault(aiAccess: .off).canOpenTempAi)
        #expect(sampleVault(aiAccess: .off).tempAiChoices == [.read, .write])
        #expect(sampleVault(aiAccess: .read).canOpenTempAi)
        #expect(sampleVault(aiAccess: .read).tempAiChoices == [.write])
        #expect(!sampleVault(aiAccess: .write).canOpenTempAi)
        #expect(!sampleVault(lock: .pin, encrypted: true).canOpenTempAi)
        #expect(!sampleVault(role: .editor).canOpenTempAi)
    }

    @Test func newLocalVaultSetsCloudTogglesAndAiByTier() {
        let standard = VaultOps.newLocalVault(id: "a", ownerId: "u1", changes: VaultChanges(name: "A"), now: 1)
        #expect(standard.ai_access == .write)
        #expect(standard.cloud_translate == true)
        #expect(standard.photo_ocr == true)
        let off = VaultOps.newLocalVault(id: "b", ownerId: "u1", changes: VaultChanges(name: "B", pin: pinHash, photo_ocr: false), now: 1)
        #expect(off.ai_access == .off)
        #expect(off.cloud_translate == true)
        #expect(off.photo_ocr == false)
        let e2ee = VaultOps.newLocalVault(id: "c", ownerId: "u1", changes: VaultChanges(name: "C", cloud_translate: true, encryption: encryption), now: 1)
        #expect(e2ee.ai_access == .off)
        #expect(e2ee.cloud_translate == false)
        #expect(e2ee.photo_ocr == false)
    }

    @Test func applyKeepsCloudTogglesAndTimedAiInStep() {
        let session = sampleVault(aiTempAccess: .write, aiAccessUntil: 9_000)
        var screenLocked = session
        screenLocked.lock = .pin
        screenLocked.pin = pinHash

        // An explicit change wins; a Screen-Locked space keeps its toggles and its session.
        let locked = VaultOps.apply(VaultChanges(cloud_translate: false), to: screenLocked)
        #expect(locked.cloud_translate == false)
        #expect(locked.photo_ocr != false)
        #expect(locked.ai_temp_access == .write)
        #expect(VaultOps.apply(VaultChanges(name: "R"), to: locked).ai_access_until == 9_000)

        // Making a Standard space private ends its session.
        let madePrivate = VaultOps.apply(VaultChanges(pin: pinHash), to: session)
        #expect(madePrivate.ai_temp_access == nil)
        #expect(madePrivate.ai_access_until == nil)

        // Encrypting turns both off and ends the session.
        let encrypted = VaultOps.apply(VaultChanges(cloud_translate: true, encryption: encryption), to: session)
        #expect(encrypted.cloud_translate == false)
        #expect(encrypted.photo_ocr == false)
        #expect(encrypted.ai_temp_access == nil)
        #expect(encrypted.ai_access_until == nil)

        // Stopping encryption keeps them off, unless the same change turns one on.
        let clear: JSONValue?? = .some(nil)
        let stopped = VaultOps.apply(VaultChanges(pin: pinHash, encryption: clear), to: encrypted)
        #expect(!stopped.isEncrypted)
        #expect(stopped.cloud_translate == false)
        #expect(stopped.photo_ocr == false)
        let stoppedOn = VaultOps.apply(VaultChanges(pin: pinHash, photo_ocr: true, encryption: clear), to: encrypted)
        #expect(stoppedOn.cloud_translate == false)
        #expect(stoppedOn.photo_ocr == true)
    }

    @Test func pendingVaultEditsCarryTheCloudToggles() async throws {
        let repo = try await makeRepo()
        try await repo.updateVaultLocal(id: "v1", changes: VaultChanges(cloud_translate: false))
        try await repo.updateVaultLocal(id: "v1", changes: VaultChanges(photo_ocr: false))
        let ops = try await repo.pendingVaultOps()
        #expect(ops.count == 1)
        #expect(ops.first?.changes == VaultChanges(cloud_translate: false, photo_ocr: false))

        // The first one acknowledged, the second still waits.
        try await repo.finishVaultOp(PendingVaultOp(op: .update, id: "v1", changes: VaultChanges(cloud_translate: false)))
        #expect(try await repo.pendingVaultOps().map(\.changes) == [VaultChanges(photo_ocr: false)])
    }

    @Test func aServerSessionKeepsEditsWaitingToSync() async throws {
        let repo = try await makeRepo()
        try await repo.updateVaultLocal(id: "v1", changes: VaultChanges(photo_ocr: false))
        var server = personal
        server.name = "Old name"
        server.photo_ocr = true
        server.ai_temp_access = .read
        server.ai_access_until = 5_000
        try await repo.setAiSessionLocal(server)
        let stored = try await repo.vaults().first { $0.id == "v1" }
        #expect(stored?.ai_temp_access == .read)
        #expect(stored?.ai_access_until == 5_000)
        #expect(stored?.photo_ocr == false)
        #expect(stored?.name == "Personal")
    }

    @Test func settingsChangesDescribeCloudTogglesAndAiSessions() {
        #expect(SettingsChanges.revertible.contains("cloud_translate"))
        #expect(SettingsChanges.revertible.contains("photo_ocr"))
        #expect(!SettingsChanges.revertible.contains("ai_session"))

        func change(_ field: String, _ before: JSONValue?, _ after: JSONValue?) -> SettingsChange {
            SettingsChange(
                id: "1", at: 1, scope: "space", vault_id: "v1", vault_name: "S",
                user_id: "u1", actor_id: "u1", actor_name: "Me", via: nil,
                field: field, before: before, after: after
            )
        }
        #expect(SettingsChanges.describe(change("cloud_translate", .bool(true), .bool(false))) == SettingsChanges.Description(what: "Cloud translation", from: "On", to: "Off"))
        #expect(SettingsChanges.describe(change("photo_ocr", .bool(true), .bool(false))) == SettingsChanges.Description(what: "Photo search & OCR", from: "On", to: "Off"))
        #expect(
            SettingsChanges.describe(change("ai_session", nil, .object(["access": .string("write"), "minutes": .int(15)])))
                == SettingsChanges.Description(what: "Opened temporary AI access (Read and write, 15 min)")
        )
        #expect(SettingsChanges.describe(change("ai_session", .object(["access": .string("read")]), nil)) == SettingsChanges.Description(what: "Revoked temporary AI access"))
    }
}
