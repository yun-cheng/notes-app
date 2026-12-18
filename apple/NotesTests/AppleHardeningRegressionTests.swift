import CryptoKit
import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class AppleHardeningRegressionTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
    }

    override func tearDown() async throws {
        if let model, let server {
            model.calls.reset()
            await NotesTestEnv.tearDown(model: model, server: server)
        }
    }

    func testLockAllDrainsBeforeLockFlushAndInflightEncryptedWritesBeforeForgettingKey() async throws {
        let account = server.snapshot().account
        let space = FakeNotesHttpServer.makeVault(id: "v-flush-\(account.id)", name: "Encrypted Notes", ownerId: account.id)
        server.withState { $0.vaults.append(space) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(space.id) != nil }

        let saved = await model.save([Entry(kind: .note, title: "Initial", content: Doc.fromText("Before lock"), tags: [])], SaveOptions(vaultId: space.id))
        guard case .saved(let ids, _) = saved, let cardId = ids.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(cardId) != nil }

        let targetVault = try XCTUnwrap(model.vault(space.id))
        _ = try await VaultEncryption(model: model).encrypt(targetVault, pin: "4321")
        try await NotesTestEnv.waitUntil { self.model.vault(space.id)?.isEncrypted == true }

        // Register a before-lock flush hook (simulating EntrySheet / DocEditor flushing pending edits on lock).
        let token = model.registerBeforeLockFlush { [weak self] in
            self?.model.updateText(cardId, typed: true) { card in
                card.title = "Flushed On Lock"
                card.content = Doc.fromText("Persisted before key zeroized")
            }
        }
        defer { model.unregisterBeforeLockFlush(token) }

        // Lock immediately: UI state locks synchronously, while in-flight E2EE edit finishes encrypting first.
        model.lockAll()
        XCTAssertTrue(model.lockedVaults.contains(space.id))

        try await NotesTestEnv.waitUntil {
            self.model.card(cardId) == nil && self.model.repo.keyring.key(space.id) == nil
        }

        // Unlock again and confirm the flushed edit survived encrypted in SQLite without VaultLocked loss.
        let encryptedVault = try XCTUnwrap(model.vault(space.id))
        let unlocked = await model.unlock(encryptedVault, pin: "4321", recoveryKey: false)
        XCTAssertTrue(unlocked)
        try await NotesTestEnv.waitUntil {
            self.model.card(cardId)?.title == "Flushed On Lock"
        }
        XCTAssertEqual(Doc.plainText(try XCTUnwrap(model.card(cardId)).content), "Persisted before key zeroized")
    }

    func testSignOutThenImmediateResignInSerializesCleanlyWithoutDeletingNewDB() async throws {
        let accountId = server.snapshot().account.id
        let snap = server.snapshot()
        let info = FakeNotesHttpServer.makeSessionInfo(user: snap.account, vaults: snap.vaults, token: "fresh-token")

        // Rapidly sign out and immediately sign back in (no wait for network signOut).
        model.signOut()
        await model.signedIn(info, token: "fresh-token")
        model.setLiveActive(false)

        try await NotesTestEnv.waitUntil { self.model.phase == .signedIn && self.model.account?.id == accountId && self.model.loaded }
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id)
        let saved = await model.save([Entry(kind: .note, title: "After quick re-login", content: Doc.fromText("Still works"), tags: [])], SaveOptions(vaultId: vaultId))
        guard case .saved(let ids, _) = saved, let id = ids.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(id)?.title == "After quick re-login" }
        XCTAssertTrue(FileManager.default.fileExists(atPath: AppModel.database(for: accountId)))
    }

    func testUnlockCancelledByLockAllDoesNotReopenOrCountPinFailure() async throws {
        let account = server.snapshot().account
        let space = FakeNotesHttpServer.makeVault(id: "v-race-\(account.id)", name: "Race Vault", ownerId: account.id)
        server.withState { $0.vaults.append(space) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(space.id) != nil }

        let targetVault = try XCTUnwrap(model.vault(space.id))
        _ = try await VaultEncryption(model: model).encrypt(targetVault, pin: "7890")
        try await NotesTestEnv.waitUntil { self.model.vault(space.id)?.isEncrypted == true }

        model.lockAll()
        try await NotesTestEnv.waitUntil { self.model.repo.keyring.key(space.id) == nil }

        let encryptedVault = try XCTUnwrap(model.vault(space.id))
        var unlockStarted = false
        let unlockTask = Task {
            unlockStarted = true
            return await self.model.unlock(encryptedVault, pin: "7890")
        }
        while !unlockStarted { await Task.yield() }
        try await Task.sleep(for: .milliseconds(15))
        model.lockAll()

        let result = await unlockTask.value
        XCTAssertNotEqual(result, .wrong)
        XCTAssertEqual(model.pinFailures, 0)
        try await NotesTestEnv.waitUntil {
            self.model.lockedVaults.contains(space.id) && self.model.repo.keyring.key(space.id) == nil
        }
    }

    func testCallSafeTitleAndOnVaultsLockedRespectHiddenAndDisguisedSpaces() async throws {
        let account = server.snapshot().account
        let hiddenVault = FakeNotesHttpServer.makeVault(
            id: "v-call-hidden-\(account.id)",
            name: "Secret Bunker",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("1111"),
            hidden: true,
            members: 2
        )
        var disguisedVault = FakeNotesHttpServer.makeVault(
            id: "v-call-disguised-\(account.id)",
            name: "Real Therapy Notes",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("2222"),
            hidden: false,
            members: 2
        )
        disguisedVault.locked_display = Vault.LockedDisplay(mode: .disguise, name: "Grocery List", icon: nil, preview: "Milk")
        server.withState {
            $0.vaults.append(hiddenVault)
            $0.vaults.append(disguisedVault)
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.vault(hiddenVault.id) != nil && self.model.vault(disguisedVault.id) != nil
        }

        // While locked, never expose real names.
        XCTAssertEqual(CallController.safeCallTitle(vaultId: hiddenVault.id, fallback: hiddenVault.name, model: model), "Notes call")
        XCTAssertEqual(CallController.safeCallTitle(vaultId: disguisedVault.id, fallback: disguisedVault.name, model: model), "Grocery List")

        // Even while unlocked, CallKit surfaces (`forceLocked: true`) must still redact hidden & disguised names.
        let unlockedHidden = await model.unlock(try XCTUnwrap(model.vault(hiddenVault.id)), pin: "1111", recoveryKey: false)
        let unlockedDisguised = await model.unlock(try XCTUnwrap(model.vault(disguisedVault.id)), pin: "2222", recoveryKey: false)
        XCTAssertTrue(unlockedHidden)
        XCTAssertTrue(unlockedDisguised)

        XCTAssertEqual(CallController.safeCallTitle(vaultId: hiddenVault.id, fallback: hiddenVault.name, model: model, forceLocked: true), "Notes call")
        XCTAssertEqual(CallController.safeCallTitle(vaultId: disguisedVault.id, fallback: disguisedVault.name, model: model, forceLocked: true), "Grocery List")
        XCTAssertEqual(CallController.safeCallTitle(vaultId: disguisedVault.id, fallback: disguisedVault.name, model: model, forceLocked: false), "Real Therapy Notes")

        // Locking a vault dismisses an open greenRoom sheet targeting that vault.
        model.calls.greenRoom = .start(vault: try XCTUnwrap(model.vault(hiddenVault.id)), kind: .voice)
        model.lock(hiddenVault.id)
        XCTAssertNil(model.calls.greenRoom)
    }

    func testDeleteAccountSummaryAndVisibleVaultDisplayMaskLockedSpaces() async throws {
        let account = server.snapshot().account
        let hiddenVault = FakeNotesHttpServer.makeVault(
            id: "v-hid-\(account.id)",
            name: "Ultra Secret",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("1234"),
            hidden: true
        )
        var disguisedVault = FakeNotesHttpServer.makeVault(
            id: "v-dis-\(account.id)",
            name: "Private Journal",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("1234"),
            hidden: false
        )
        disguisedVault.locked_display = Vault.LockedDisplay(mode: .disguise, name: "Recipes", icon: nil, preview: nil)
        var lockedVault = FakeNotesHttpServer.makeVault(
            id: "v-lck-\(account.id)",
            name: "Taxes",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("1234"),
            hidden: false
        )
        lockedVault.locked_display = Vault.LockedDisplay(mode: .locked)
        let openVault = FakeNotesHttpServer.makeVault(
            id: "v-open-\(account.id)",
            name: "Work",
            ownerId: account.id
        )
        server.withState {
            $0.vaults.append(contentsOf: [hiddenVault, disguisedVault, lockedVault, openVault])
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(openVault.id) != nil }

        let summary = AccountSummary(
            vaults: [
                AccountSummary.OwnedVault(id: hiddenVault.id, name: hiddenVault.name, cards: 42, others: 1),
                AccountSummary.OwnedVault(id: disguisedVault.id, name: disguisedVault.name, cards: 17, others: 2),
                AccountSummary.OwnedVault(id: lockedVault.id, name: lockedVault.name, cards: 9, others: 0),
                AccountSummary.OwnedVault(id: openVault.id, name: openVault.name, cards: 3, others: 1),
            ],
            joined: 0
        )

        let rows = DeleteAccountSummaryFormatter.rows(summary: summary, vaults: model.vaults, lockedVaults: model.lockedVaults)
        XCTAssertFalse(rows.contains { $0.id == hiddenVault.id })
        XCTAssertEqual(rows.first { $0.id == disguisedVault.id }?.text, "Recipes")
        XCTAssertEqual(rows.first { $0.id == lockedVault.id }?.text, "Taxes (locked)")
        XCTAssertEqual(rows.first { $0.id == openVault.id }?.text, "Work: 3 entries, shared with 1 person who'll lose it")

        // Cross-space visibleVaultDisplay checks:
        XCTAssertNil(model.visibleVaultDisplay(hiddenVault.id))
        let disDisplay = try XCTUnwrap(model.visibleVaultDisplay(disguisedVault.id))
        XCTAssertEqual(disDisplay.name, "Recipes")
        XCTAssertFalse(disDisplay.showLock)
        let lckDisplay = try XCTUnwrap(model.visibleVaultDisplay(lockedVault.id))
        XCTAssertEqual(lckDisplay.name, "Taxes")
        XCTAssertTrue(lckDisplay.showLock)
    }

    func testRemindersShouldPreservePendingDropsHiddenAndUnmaskedLockedReminders() {
        let locked: Set<String> = ["v-hidden", "v-private"]
        let hidden: Set<String> = ["v-hidden"]

        // Hidden locked space reminder is NEVER preserved once locked (even if masked).
        XCTAssertFalse(Reminders.shouldPreservePending(
            userInfo: ["reminderVaultId": "v-hidden", "isPrivate": true, "isHidden": true],
            locked: locked,
            hiddenVaultIds: hidden
        ))
        XCTAssertFalse(Reminders.shouldPreservePending(
            userInfo: ["reminderVaultId": "v-hidden", "isPrivate": true],
            locked: locked,
            hiddenVaultIds: hidden
        ))

        // Unmasked private reminder is NEVER preserved.
        XCTAssertFalse(Reminders.shouldPreservePending(
            userInfo: ["reminderVaultId": "v-private", "isPrivate": false],
            locked: locked,
            hiddenVaultIds: hidden
        ))

        // Masked non-hidden locked reminder IS preserved across background lock.
        XCTAssertTrue(Reminders.shouldPreservePending(
            userInfo: ["reminderVaultId": "v-private", "isPrivate": true, "isHidden": false],
            locked: locked,
            hiddenVaultIds: hidden
        ))
    }

    func testWindowStateClearsReplyAcrossSpacesAndFlushesPendingOpenEntry() {
        let window = WindowState(initialPage: .journal(StreamFilter(vaultId: "v-a")), persistsTabs: false)
        let cardA = Card(id: "c-a", vaultId: "v-a", updatedAt: 100, deleted: false, seq: 1, payload: ["type": "note", "title": "A", "content": Doc.empty, "tags": []])
        window.replyingTo = ReplyTarget(card: cardA, quote: nil)

        // Switching to a different space clears replyingTo.
        window.page = .journal(StreamFilter(vaultId: "v-b"))
        XCTAssertNil(window.replyingTo)

        // Back navigation to another space also clears replyingTo.
        let cardB = Card(id: "c-b", vaultId: "v-b", updatedAt: 101, deleted: false, seq: 2, payload: ["type": "note", "title": "B", "content": Doc.empty, "tags": []])
        window.replyingTo = ReplyTarget(card: cardB, quote: nil)
        window.back()
        XCTAssertNil(window.replyingTo)

        // Deferred entry presentation flushes cleanly.
        window.pendingOpenEntry = "c-deferred"
        window.flushPendingOpenEntry()
        XCTAssertEqual(window.openEntry, "c-deferred")
        XCTAssertNil(window.pendingOpenEntry)
    }

    func testDocEditorShouldRebuildPartsAndEntryOriginalSnapshotAndSafeAttachmentRemoval() {
        let v1 = Doc.fromText("Version 1")
        let v2 = Doc.fromText("Version 2")
        let localTyping = Doc.fromText("Typing locally")

        // External update (Undo / Redo / Version restore) with no pending save and clean buffer -> rebuild.
        XCTAssertTrue(DocEditor.shouldRebuildParts(incoming: v1, saved: v2, currentOutput: v2, hasPendingSave: false))
        // Identical incoming content -> no rebuild.
        XCTAssertFalse(DocEditor.shouldRebuildParts(incoming: v2, saved: v2, currentOutput: v2, hasPendingSave: false))
        // Pending local save -> do NOT clobber typing.
        XCTAssertFalse(DocEditor.shouldRebuildParts(incoming: v1, saved: v2, currentOutput: localTyping, hasPendingSave: true))
        // Unsaved local buffer differs from saved -> do NOT clobber typing.
        XCTAssertFalse(DocEditor.shouldRebuildParts(incoming: v1, saved: v2, currentOutput: localTyping, hasPendingSave: false))

        // EntryOriginalSnapshot detects both payload edits and vault moves, and rejects cross-card mismatch.
        let basePayload: [String: JSONValue] = ["type": "note", "title": "Original", "content": v1, "tags": []]
        let snap = EntryOriginalSnapshot(cardId: "card-1", vaultId: "vault-a", payload: basePayload)
        let unchanged = Card(id: "card-1", vaultId: "vault-a", updatedAt: 1, deleted: false, seq: 1, payload: basePayload)
        let moved = Card(id: "card-1", vaultId: "vault-b", updatedAt: 2, deleted: false, seq: 1, payload: basePayload)
        let otherCard = Card(id: "card-2", vaultId: "vault-b", updatedAt: 2, deleted: false, seq: 1, payload: basePayload)
        XCTAssertFalse(snap.differs(from: unchanged))
        XCTAssertTrue(snap.differs(from: moved))
        XCTAssertFalse(snap.differs(from: otherCard))

        // Attachment removal by ID is idempotent and never crashes on duplicate/stale taps.
        let n1: JSONValue = ["type": "photo", "attrs": ["id": "p1"]]
        let n2: JSONValue = ["type": "photo", "attrs": ["id": "p2"]]
        var list: [JSONValue] = [n1, n2]
        JournalBox.removeAttachment(from: &list, matching: n1)
        XCTAssertEqual(list, [n2])
        // Second tap on already-removed n1 is a safe no-op (no Index out of range crash).
        JournalBox.removeAttachment(from: &list, matching: n1)
        XCTAssertEqual(list, [n2])
    }
}
