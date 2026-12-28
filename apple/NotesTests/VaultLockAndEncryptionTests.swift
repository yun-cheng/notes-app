import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class VaultLockAndEncryptionTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
    }

    override func tearDown() async throws {
        if let model, let server {
            await NotesTestEnv.tearDown(model: model, server: server)
        }
    }

    func testPinLockedVaultHidesCardsUntilUnlockedAndThrottlesAfterFiveFailures() async throws {
        let account = server.snapshot().account
        let pinVault = FakeNotesHttpServer.makeVault(
            id: "v-pin-\(account.id)",
            name: "Safe",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("2468")
        )
        server.withState { s in
            s.vaults.append(pinVault)
            s.seq += 1
            s.records["pin-secret-1"] = CardRecord(
                id: "pin-secret-1", vault_id: pinVault.id, updated_at: 2_000, deleted: false, seq: s.seq,
                payload: #"{"type":"note","title":"","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hidden behind PIN"}]}]},"tags":[],"createdAt":2000}"#
            )
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(pinVault.id) != nil }

        // Locked by default: card must not appear in index or readableVaultIds.
        XCTAssertTrue(model.lockedVaults.contains(pinVault.id))
        XCTAssertFalse(model.readableVaultIds.contains(pinVault.id))
        XCTAssertNil(model.card("pin-secret-1"))

        // 5 wrong attempts trigger throttling on the 6th.
        let v = try XCTUnwrap(model.vault(pinVault.id))
        for _ in 0..<VaultGuard.freeTries {
            let res = await model.unlock(v, pin: "0000")
            XCTAssertEqual(res, .wrong)
        }
        let throttled = await model.unlock(v, pin: "2468")
        XCTAssertEqual(throttled, .throttled)
        XCTAssertTrue(model.lockedVaults.contains(pinVault.id))

        // Direct unlock helper (bypasses throttle timer in tests) opens the vault and reveals the card.
        let opened = await model.unlock(v, pin: "2468", recoveryKey: false)
        XCTAssertTrue(opened)
        try await NotesTestEnv.waitUntil { self.model.card("pin-secret-1") != nil }
        XCTAssertFalse(model.lockedVaults.contains(pinVault.id))
        XCTAssertTrue(model.readableVaultIds.contains(pinVault.id))

        // Locking removes card from index again.
        model.lock(pinVault.id)
        try await NotesTestEnv.waitUntil { self.model.card("pin-secret-1") == nil }
        XCTAssertTrue(model.lockedVaults.contains(pinVault.id))
    }

    func testEndToEndEncryptedVaultSealsPayloadsOnServerAndRecoversWithRecoveryKey() async throws {
        let account = server.snapshot().account
        let space = FakeNotesHttpServer.makeVault(id: "v-e2ee-\(account.id)", name: "Diary Vault", ownerId: account.id)
        server.withState { $0.vaults.append(space) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(space.id) != nil }

        let saved = await model.save([Entry(kind: .note, title: "", content: Doc.fromText("Top secret plaintext"), tags: [])], SaveOptions(vaultId: space.id))
        guard case .saved(let ids, _) = saved, let secretId = ids.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(secretId) != nil }

        let targetVault = try XCTUnwrap(model.vault(space.id))
        let recoveryKey = try await VaultEncryption(model: model).encrypt(targetVault, pin: "9753")
        XCTAssertFalse(recoveryKey.isEmpty)

        // Wait for encrypted record to land on the server and verify ciphertext on the wire.
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            guard let rec = self.server.snapshot().records[secretId] else { return false }
            return VaultCrypto.isEncrypted(rec.payload) && !rec.payload.contains("Top secret plaintext")
        }

        // Lock all -> plaintext card disappears synchronously, then async drain forgets the key.
        model.lockAll()
        XCTAssertNil(model.card(secretId))
        try await NotesTestEnv.waitUntil { self.model.repo.keyring.key(space.id) == nil }

        // Recover with the recovery key + new PIN -> key restored and plaintext readable again.
        let encryptedVault = try XCTUnwrap(model.vault(space.id))
        let recovered = try await VaultEncryption(model: model).recover(encryptedVault, recoveryKey: recoveryKey, newPin: "8642")
        XCTAssertTrue(recovered)
        try await NotesTestEnv.waitUntil {
            self.model.card(secretId).map { Doc.plainText($0.content) } == "Top secret plaintext"
        }
    }

    func testWithheldSpaceExcludedFromReadableVaults() async throws {
        let account = server.snapshot().account
        let withheldVault = FakeNotesHttpServer.makeVault(
            id: "v-withheld-\(account.id)",
            name: "Awaiting Key",
            ownerId: "other-owner",
            lock: .pin,
            role: .editor,
            members: 2,
            withheld: true
        )
        server.withState { $0.vaults.append(withheldVault) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(withheldVault.id) != nil }

        XCTAssertFalse(model.readableVaultIds.contains(withheldVault.id))
    }

    func testLockAfterLeavingSpaceLocksOnUnfocusAndPreservesSubViews() async throws {
        let prevLockAfter = DisplayPrefs.shared.lockAfter
        defer { DisplayPrefs.shared.lockAfter = prevLockAfter }

        DisplayPrefs.shared.lockAfter = "space"
        XCTAssertNil(DisplayPrefs.shared.lockIdleSeconds)
        XCTAssertTrue(DisplayPrefs.shared.lockOnSpaceLeave)

        let account = server.snapshot().account
        let defaultVaultId = "vault-\(account.id)"
        let pin = VaultPin.hash("2468")
        let lockedVault = FakeNotesHttpServer.makeVault(
            id: "v-unfocus-\(account.id)",
            name: "Private Unfocus",
            ownerId: account.id,
            lock: .pin,
            pin: pin
        )
        server.withState { s in
            s.vaults.append(lockedVault)
            s.seq += 1
            s.records["unfocus-card-1"] = CardRecord(
                id: "unfocus-card-1", vault_id: lockedVault.id, updated_at: 3_000, deleted: false, seq: s.seq,
                payload: #"{"type":"note","title":"","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Private unfocus note"}]}]},"tags":[],"createdAt":3000}"#
            )
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(lockedVault.id) != nil }

        let window = WindowState(initialPage: .journal(StreamFilter(vaultId: lockedVault.id)), persistsTabs: false)
        window.attach(to: model)
        model.markWindowActive(window)
        defer { window.detach() }

        let unlocked = await model.unlock(lockedVault, pin: "2468")
        XCTAssertEqual(unlocked, .ok)
        XCTAssertFalse(model.lockedVaults.contains(lockedVault.id))

        // Navigating to the space's own sub-views keeps it unlocked.
        window.page = .spaceSettings(lockedVault.id)
        window.page = .journal(StreamFilter(vaultId: lockedVault.id, archived: true))
        window.page = .photos(StreamFilter(vaultId: lockedVault.id, across: false))
        XCTAssertFalse(model.lockedVaults.contains(lockedVault.id))

        // Switching tabs to another space locks the previous space immediately.
        let otherTab = window.openTab(.journal(StreamFilter(vaultId: defaultVaultId)), activate: true)
        XCTAssertTrue(model.lockedVaults.contains(lockedVault.id))

        // Switching back to the private space tab, unlocking, then switching active windows locks it too.
        window.selectTab(window.tabs.first!.id)
        _ = await model.unlock(lockedVault, pin: "2468")
        XCTAssertFalse(model.lockedVaults.contains(lockedVault.id))
        let secondWindow = WindowState(initialPage: .journal(StreamFilter(vaultId: defaultVaultId)), persistsTabs: false)
        secondWindow.attach(to: model)
        defer { secondWindow.detach() }
        model.markWindowActive(secondWindow)
        XCTAssertTrue(model.lockedVaults.contains(lockedVault.id))

        // Closing the active window showing a private space locks it when another window remains open.
        let closingWindow = WindowState(initialPage: .journal(StreamFilter(vaultId: lockedVault.id)), persistsTabs: false)
        closingWindow.attach(to: model)
        model.markWindowActive(closingWindow)
        _ = await model.unlock(lockedVault, pin: "2468")
        XCTAssertFalse(model.lockedVaults.contains(lockedVault.id))
        closingWindow.detach()
        XCTAssertTrue(model.lockedVaults.contains(lockedVault.id))

        // Staging screen (Settings -> Vaults) preserves unlock until entering a cross-space content view.
        model.markWindowActive(window)
        window.selectTab(otherTab)
        window.page = .settings
        _ = await model.unlock(lockedVault, pin: "2468")
        window.page = .vaults
        XCTAssertFalse(model.lockedVaults.contains(lockedVault.id))
        window.page = .calendar(StreamFilter(type: .todo, across: true))
        XCTAssertTrue(model.lockedVaults.contains(lockedVault.id))

        // Unlocking a card inside an EntrySheet over a cross-space view locks its space when the sheet closes.
        window.openEntry = "unfocus-card-1"
        _ = await model.unlock(lockedVault, pin: "2468")
        XCTAssertFalse(model.lockedVaults.contains(lockedVault.id))
        window.openEntry = nil
        XCTAssertTrue(model.lockedVaults.contains(lockedVault.id))

        // Turning "Leaving the space" on while unfocused locks open spaces immediately.
        DisplayPrefs.shared.lockAfter = "5"
        window.page = .journal(StreamFilter(vaultId: lockedVault.id))
        _ = await model.unlock(lockedVault, pin: "2468")
        window.page = .settings
        XCTAssertFalse(model.lockedVaults.contains(lockedVault.id))
        DisplayPrefs.shared.lockAfter = "space"
        model.onLockAfterChanged()
        XCTAssertTrue(model.lockedVaults.contains(lockedVault.id))
    }

    /// A Screen-Locked space of this account's own, synced to the model.
    private func addScreenLockedVault(_ change: (inout Vault) -> Void = { _ in }) async throws -> Vault {
        let account = server.snapshot().account
        var vault = FakeNotesHttpServer.makeVault(
            id: "v-timed-ai-\(account.id)",
            name: "Personal",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("2468")
        )
        change(&vault)
        let added = vault
        server.withState { s in s.vaults.append(added) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(added.id) != nil }
        return added
    }

    func testTimedAiSessionStartsExtendsAndRevokes() async throws {
        let vault = try await addScreenLockedVault()

        let started = await model.setAiSession(vault.id, access: .read)
        XCTAssertTrue(started)
        let session = try XCTUnwrap(model.vault(vault.id)?.aiSession())
        XCTAssertEqual(session.access, .read)
        XCTAssertFalse(session.ending)

        // +15 min adds to the time left.
        let extended = await model.setAiSession(vault.id, access: .read, minutes: 15, extend: true)
        XCTAssertTrue(extended)
        let until = try XCTUnwrap(model.vault(vault.id)?.ai_access_until)
        XCTAssertEqual(until - session.until, 15 * 60_000)
        XCTAssertEqual(server.snapshot().vaults.first { $0.id == vault.id }?.ai_access_until, until)

        let revoked = await model.setAiSession(vault.id, access: nil)
        XCTAssertTrue(revoked)
        XCTAssertNil(model.vault(vault.id)?.ai_temp_access)
        XCTAssertNil(model.vault(vault.id)?.aiSession())
    }

    func testLockNowEndsTheTimedAiSession() async throws {
        let vault = try await addScreenLockedVault()
        let stored = try XCTUnwrap(model.vault(vault.id))
        let opened = await model.unlock(stored, pin: "2468", recoveryKey: false)
        XCTAssertTrue(opened)
        await model.setAiSession(vault.id, access: .write)
        XCTAssertNotNil(model.vault(vault.id)?.aiSession())

        model.lockNow(vault.id)
        XCTAssertTrue(model.lockedVaults.contains(vault.id))
        try await NotesTestEnv.waitUntil {
            self.server.snapshot().vaults.first { $0.id == vault.id }?.ai_temp_access == nil
                && self.model.vault(vault.id)?.ai_temp_access == nil
        }
    }

    func testPhotosAreScannedOnlyInKnownSpacesThatAllowIt() async throws {
        let vault = try await addScreenLockedVault { $0.photo_ocr = false }
        let data = Data([0, 1, 2, 3])
        let missing = await model.scanPhotoVision(photoId: "p1", vaultId: "v-missing", data: data)
        XCTAssertEqual(missing, "Space not found.")
        let off = await model.scanPhotoVision(photoId: "p1", vaultId: vault.id, data: data)
        XCTAssertEqual(off, "Photo search & OCR is turned off for this space.")
        XCTAssertFalse(model.eligibleVisionMedia().contains { $0.vaultId == vault.id })
    }

    func testThePickedFolderIsKeptForEachAccount() {
        let first = WindowState()
        first.attach(to: model)
        first.syncAccount(model: model)
        first.pickedFolderId = FolderTab.shared
        let next = WindowState()
        next.attach(to: model)
        next.syncAccount(model: model)
        XCTAssertEqual(next.pickedFolderId, FolderTab.shared)
        WindowState.forgetSaved(accountId: model.accountId)
        let after = WindowState()
        after.attach(to: model)
        after.syncAccount(model: model)
        XCTAssertEqual(after.pickedFolderId, FolderTab.all)
        XCTAssertNil(UserDefaults.standard.string(forKey: "chatFolderTab"), "Never one for every account")
        for window in [first, next, after] { window.detach() }
    }

    func testSpaceMenuItemsIncludeCompactSharedActionsAndTempAi() async throws {
        let window = WindowState()
        let personal = try XCTUnwrap(model.vaults.first { !$0.isPrivate && !$0.isEncrypted })

        // Standard unlocked owner vault with permanent AI off/read offers Allow AI for 5 min, not Lock now.
        let standardItems = SpaceMenuButton.menuItems(
            vault: personal,
            model: model,
            window: window,
            includeCalls: false
        )
        XCTAssertTrue(standardItems.contains { $0.id == "ai-temp-session" && $0.label == "Allow AI for 5 min" && !$0.checked })
        XCTAssertFalse(standardItems.contains { $0.id == "lock-now" })
        XCTAssertFalse(standardItems.contains { $0.id == "notify" || $0.id == "room-info" })

        // Compact phone shared space callbacks appear in menu and execute when picked.
        var notifyTapped = false
        var roomInfoTapped = false
        var mutedVault = personal
        mutedVault.members = 2
        mutedVault.notify = VaultNotify(mode: .all, mutedUntil: Int64(Date().timeIntervalSince1970 * 1000) + 600_000)
        let compactSharedItems = SpaceMenuButton.menuItems(
            vault: mutedVault,
            model: model,
            window: window,
            includeCalls: true,
            onNotify: { notifyTapped = true },
            onRoomInfo: { roomInfoTapped = true }
        )
        let notifyItem = try XCTUnwrap(compactSharedItems.first { $0.id == "notify" })
        XCTAssertEqual(notifyItem.icon, "bell.slash")
        notifyItem.onPick()
        XCTAssertTrue(notifyTapped)

        let infoItem = try XCTUnwrap(compactSharedItems.first { $0.id == "room-info" })
        infoItem.onPick()
        XCTAssertTrue(roomInfoTapped)
        XCTAssertTrue(compactSharedItems.contains { $0.id == "call-voice" })
        XCTAssertTrue(compactSharedItems.contains { $0.id == "call-video" })

        // Screen-Locked vault with active temporary AI session shows Lock now + Revoke temporary AI (checked).
        let locked = try await addScreenLockedVault()
        let stored = try XCTUnwrap(model.vault(locked.id))
        _ = await model.unlock(stored, pin: "2468", recoveryKey: false)
        await model.setAiSession(locked.id, access: .read)
        let activeVault = try XCTUnwrap(model.vault(locked.id))
        let activeItems = SpaceMenuButton.menuItems(vault: activeVault, model: model, window: window)
        XCTAssertTrue(activeItems.contains { $0.id == "lock-now" })
        XCTAssertTrue(activeItems.contains { $0.id == "ai-temp-session" && $0.label == "Revoke temporary AI" && $0.checked })
    }

    func testDisguisedLockedVaultMasksIdentityAndUsesDiscreetUnlockScreen() async throws {
        let account = server.snapshot().account
        let disguisedVault = FakeNotesHttpServer.makeVault(
            id: "v-disguised-\(account.id)",
            name: "Private journal",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("1234"),
            lockedDisplay: Vault.LockedDisplay(
                mode: .disguise,
                name: "Reading list",
                icon: "📚",
                preview: "3 articles saved"
            )
        )
        let plainDiary = FakeNotesHttpServer.makeVault(
            id: "v-diary-\(account.id)",
            name: "Diary",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("1234")
        )
        server.withState { s in
            s.vaults.append(contentsOf: [disguisedVault, plainDiary])
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.vault(disguisedVault.id) != nil && self.model.vault(plainDiary.id) != nil
        }

        let loadedDisguised = try XCTUnwrap(model.vault(disguisedVault.id))
        let loadedDiary = try XCTUnwrap(model.vault(plainDiary.id))
        XCTAssertTrue(model.lockedVaults.contains(loadedDisguised.id))
        XCTAssertTrue(loadedDisguised.usesDiscreetUnlockScreen)
        XCTAssertFalse(loadedDiary.usesDiscreetUnlockScreen)

        let display = loadedDisguised.resolveLockedDisplay(locked: true)
        XCTAssertEqual(display.name, "Reading list")
        XCTAssertNotEqual(display.name, "Private journal")
        XCTAssertEqual(display.icon, "📚")
        XCTAssertEqual(display.preview, "3 articles saved")
        XCTAssertEqual(display.style, .disguise)
        XCTAssertFalse(display.showLockIcon)

        XCTAssertEqual(SpaceAvatar.resolve(vault: loadedDisguised, locked: true), .emoji("📚"))

        // WindowState clears spaceSettingsRoute when leaving Space Settings.
        let defaultVaultId = "vault-\(account.id)"
        let window = WindowState(initialPage: .spaceSettings(defaultVaultId), persistsTabs: false)
        window.spaceSettingsRoute = .privacy
        window.paletteInitialQuery = "/"
        window.page = .journal(StreamFilter(vaultId: defaultVaultId))
        XCTAssertNil(window.spaceSettingsRoute)
        XCTAssertEqual(window.paletteInitialQuery, "/")
    }
}
