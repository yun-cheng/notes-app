import Foundation
import Testing

@testable import NotesKit

@Suite struct PrivacyTiersTests {
    private func sampleVault(
        lock: Vault.Lock = .none,
        encrypted: Bool = false,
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
            ai_access: .off,
            created_at: 1,
            pin: nil,
            hidden: false,
            role: .owner,
            encryption: encrypted ? .object(["kdf": .string("argon2id")]) : nil,
            ai_temp_access: aiTempAccess,
            ai_access_until: aiAccessUntil,
            cloud_translate: cloudTranslate,
            photo_ocr: photoOcr
        )
    }

    @Test func privacyTierDerivation() {
        #expect(sampleVault().privacyTier == .standard)
        #expect(sampleVault(lock: .pin).privacyTier == .locked)
        #expect(sampleVault(lock: .pin, encrypted: true).privacyTier == .encrypted)
    }

    @Test func cloudTogglesAllowedOnStandardAndScreenLockedOnly() {
        let standard = sampleVault()
        #expect(standard.allowsCloudTranslate)
        #expect(standard.allowsPhotoOcr)

        let locked = sampleVault(lock: .pin)
        #expect(locked.allowsCloudTranslate)
        #expect(locked.allowsPhotoOcr)

        let lockedOff = sampleVault(lock: .pin, cloudTranslate: false, photoOcr: false)
        #expect(!lockedOff.allowsCloudTranslate)
        #expect(!lockedOff.allowsPhotoOcr)

        let encrypted = sampleVault(lock: .pin, encrypted: true, cloudTranslate: true, photoOcr: true)
        #expect(!encrypted.allowsCloudTranslate)
        #expect(!encrypted.allowsPhotoOcr)
    }

    @Test func activeAiSessionRespectsExpiryAndEncryption() {
        let now: Int64 = 1_000_000
        let active = sampleVault(lock: .pin, aiTempAccess: .read, aiAccessUntil: now + 95_000)
        let session = active.activeAiSession(nowMs: now)
        #expect(session?.access == .read)
        #expect(session?.remainingMs == 95_000)
        #expect(PrivacyTiers.formatCountdown(95_000) == "1:35")

        #expect(active.activeAiSession(nowMs: now + 95_000) == nil)
        #expect(active.activeAiSession(nowMs: now + 100_000) == nil)

        let encrypted = sampleVault(lock: .pin, encrypted: true, aiTempAccess: .read, aiAccessUntil: now + 60_000)
        #expect(encrypted.activeAiSession(nowMs: now) == nil)
    }

    @Test func formatCountdownEdgeCases() {
        #expect(PrivacyTiers.formatCountdown(0) == "0:00")
        #expect(PrivacyTiers.formatCountdown(-500) == "0:00")
        #expect(PrivacyTiers.formatCountdown(1) == "0:01")
        #expect(PrivacyTiers.formatCountdown(300_000) == "5:00")
        #expect(PrivacyTiers.formatCountdown(900_000) == "15:00")
    }

    @Test func settingsChangesDescribesCloudTogglesAndAiSession() {
        #expect(SettingsChanges.revertible.contains("cloud_translate"))
        #expect(SettingsChanges.revertible.contains("photo_ocr"))
        #expect(!SettingsChanges.revertible.contains("ai_session"))

        let cloudOff = SettingsChange(
            id: "1", at: 1, scope: "space", vault_id: "v1", vault_name: "S",
            user_id: "u1", actor_id: "u1", actor_name: "Me", via: nil,
            field: "cloud_translate", before: .bool(true), after: .bool(false)
        )
        #expect(SettingsChanges.describe(cloudOff) == SettingsChanges.Description(what: "Cloud translation", from: "On", to: "Off"))

        let ocrOff = SettingsChange(
            id: "2", at: 2, scope: "space", vault_id: "v1", vault_name: "S",
            user_id: "u1", actor_id: "u1", actor_name: "Me", via: nil,
            field: "photo_ocr", before: .bool(true), after: .bool(false)
        )
        #expect(SettingsChanges.describe(ocrOff) == SettingsChanges.Description(what: "Photo search & OCR", from: "On", to: "Off"))

        let started = SettingsChange(
            id: "3", at: 3, scope: "space", vault_id: "v1", vault_name: "S",
            user_id: "u1", actor_id: "u1", actor_name: "Me", via: nil,
            field: "ai_session", before: nil, after: .object(["access": .string("read"), "minutes": .int(5)])
        )
        #expect(SettingsChanges.describe(started) == SettingsChanges.Description(what: "Allowed temporary AI access", to: "Read for 5 min"))

        let revoked = SettingsChange(
            id: "4", at: 4, scope: "space", vault_id: "v1", vault_name: "S",
            user_id: "u1", actor_id: "u1", actor_name: "Me", via: nil,
            field: "ai_session", before: .object(["access": .string("read")]), after: nil
        )
        #expect(SettingsChanges.describe(revoked) == SettingsChanges.Description(what: "Revoked temporary AI access"))
    }
}
