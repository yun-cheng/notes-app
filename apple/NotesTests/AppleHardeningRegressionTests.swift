import CryptoKit
import Foundation
import Observation
@testable import Notes
@testable import NotesKit
import SwiftUI
import Synchronization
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

        // Masked non-hidden locked reminder IS preserved across background lock for the same account.
        XCTAssertTrue(Reminders.shouldPreservePending(
            userInfo: ["reminderVaultId": "v-private", "isPrivate": true, "isHidden": false, "accountId": "acc-a"],
            locked: locked,
            hiddenVaultIds: hidden,
            accountId: "acc-a"
        ))

        // Cross-account or untagged locked reminders are NEVER preserved when a different account is active.
        XCTAssertFalse(Reminders.shouldPreservePending(
            userInfo: ["reminderVaultId": "v-private", "isPrivate": true, "isHidden": false, "accountId": "acc-a"],
            locked: locked,
            hiddenVaultIds: hidden,
            accountId: "acc-b"
        ))
        XCTAssertFalse(Reminders.shouldPreservePending(
            userInfo: ["reminderVaultId": "v-private", "isPrivate": true, "isHidden": false],
            locked: locked,
            hiddenVaultIds: hidden,
            accountId: "acc-b"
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

    func testMultiStepOfflineQueueAndConflictCopyConvergeThroughAppModel() async throws {
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id)
        let saved = await model.save(
            [
                Entry(kind: .note, title: "Conflict Note", content: Doc.fromText("Base 1"), tags: []),
                Entry(kind: .note, title: "Trash Note", content: Doc.fromText("Base 2"), tags: []),
            ],
            SaveOptions(vaultId: vaultId)
        )
        guard case .saved(let ids, _) = saved, ids.count == 2 else { return XCTFail() }
        let conflictId = ids[0]
        let trashId = ids[1]
        try await NotesTestEnv.waitUntil { self.model.card(conflictId) != nil && self.model.card(trashId) != nil }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            let recs = self.server.snapshot().records
            return recs[conflictId] != nil && recs[trashId] != nil
        }

        // Simulate transient server outage (503) while queueing edit + trash + new note locally.
        server.withState { $0.forceStatusOnSync = 503 }
        model.updateText(conflictId) { c in
            c.content = Doc.fromText("Local offline edit")
        }
        try await NotesTestEnv.waitUntil { self.model.card(conflictId).map { Doc.plainText($0.content) } == "Local offline edit" }
        model.trash([trashId])
        try await NotesTestEnv.waitUntil { self.model.index.trash.contains(where: { $0.id == trashId }) }
        let newSaved = await model.save(
            [Entry(kind: .note, title: "Queued New Note", content: Doc.fromText("Created offline"), tags: [])],
            SaveOptions(vaultId: vaultId)
        )
        guard case .saved(let newIds, _) = newSaved, let newId = newIds.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(newId) != nil }

        await model.sync?.sync()
        XCTAssertGreaterThanOrEqual(model.sync?.pending ?? 0, 3)

        // Restore server AND inject a remote winner specifically on `conflictId` so reconnect deterministically exercises both conflict copy and queue drain.
        server.withState { s in
            s.forceStatusOnSync = nil
            s.conflictCardIds.insert(conflictId)
            if var existing = s.records[conflictId] {
                existing.payload = #"{"type":"note","title":"Conflict Note","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Remote winner body"}]}]},"tags":[],"createdAt":1000}"#
                existing.updated_at += 500
                s.records[conflictId] = existing
            }
        }

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.sync?.state == .idle &&
                self.model.sync?.pending == 0 &&
                self.model.card(conflictId).map { Doc.plainText($0.content) } == "Remote winner body" &&
                self.model.index.live.contains(where: {
                    $0.id != conflictId &&
                        $0.title.contains("(conflict copy)") &&
                        Doc.plainText($0.content) == "Local offline edit"
                })
        }

        let snap = server.snapshot()
        XCTAssertEqual(snap.records[trashId]?.deleted, true)
        XCTAssertNotNil(snap.records[newId])
        XCTAssertEqual(snap.records[newId]?.deleted, false)
    }

    func testLockReUnlockStateMachineScrubsWindowStateAndPreservesQueuedEncryptedWrites() async throws {
        let account = server.snapshot().account
        let space = FakeNotesHttpServer.makeVault(id: "v-state-\(account.id)", name: "State Machine Vault", ownerId: account.id)
        server.withState { $0.vaults.append(space) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(space.id) != nil }

        let saved = await model.save(
            [Entry(kind: .note, title: "Initial E2EE", content: Doc.fromText("Step 0"), tags: [])],
            SaveOptions(vaultId: space.id)
        )
        guard case .saved(let ids, _) = saved, let cardId = ids.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(cardId) != nil }

        let targetVault = try XCTUnwrap(model.vault(space.id))
        _ = try await VaultEncryption(model: model).encrypt(targetVault, pin: "2580")
        try await NotesTestEnv.waitUntil { self.model.vault(space.id)?.isEncrypted == true }

        // Attach a window with active `replyingTo` referencing the E2EE card.
        let window = WindowState(initialPage: .journal(StreamFilter(status: .today)), persistsTabs: false)
        model.registerWindow(window)
        defer { model.unregisterWindow(window) }
        let liveCard = try XCTUnwrap(model.card(cardId))
        window.replyingTo = ReplyTarget(card: liveCard, quote: nil)

        // Cycle 1: lockAll scrubs window reply target, drains before-lock flush, and wipes key.
        let token = model.registerBeforeLockFlush { [weak self] in
            self?.model.updateText(cardId, typed: true) { card in
                card.content = Doc.fromText("Step 1 flushed")
            }
        }
        model.lockAll()
        model.unregisterBeforeLockFlush(token)
        XCTAssertTrue(model.lockedVaults.contains(space.id))
        XCTAssertNil(window.replyingTo)
        try await NotesTestEnv.waitUntil {
            self.model.card(cardId) == nil && self.model.repo.keyring.key(space.id) == nil
        }

        // Wrong PIN fails without unlocking; correct PIN unlocks and reveals flushed Step 1 edit.
        let encVault = try XCTUnwrap(model.vault(space.id))
        let wrong = await model.unlock(encVault, pin: "0000")
        XCTAssertEqual(wrong, .wrong)
        XCTAssertTrue(model.lockedVaults.contains(space.id))

        let opened1 = await model.unlock(encVault, pin: "2580")
        XCTAssertEqual(opened1, .ok)
        XCTAssertEqual(model.pinFailures, 0)
        try await NotesTestEnv.waitUntil {
            self.model.card(cardId).map { Doc.plainText($0.content) } == "Step 1 flushed"
        }

        // Cycle 2: edit again, single-vault lock, re-unlock, and verify Step 2 edit survives cleanly.
        model.updateText(cardId, typed: true) { card in
            card.content = Doc.fromText("Step 2 persisted")
        }
        try await NotesTestEnv.waitUntil {
            self.model.card(cardId).map { Doc.plainText($0.content) } == "Step 2 persisted"
        }
        model.lock(space.id)
        try await NotesTestEnv.waitUntil {
            self.model.lockedVaults.contains(space.id) &&
                self.model.card(cardId) == nil &&
                self.model.repo.keyring.key(space.id) == nil
        }

        let opened2 = await model.unlock(try XCTUnwrap(model.vault(space.id)), pin: "2580")
        XCTAssertEqual(opened2, .ok)
        try await NotesTestEnv.waitUntil {
            self.model.card(cardId).map { Doc.plainText($0.content) } == "Step 2 persisted"
        }
    }

    func testDynamicTypeAdjustmentPreservesAccessibilitySizes() {
        let prefs = DisplayPrefs.shared
        let prior = prefs.textSize
        defer { prefs.textSize = prior }

        prefs.textSize = "default"
        XCTAssertEqual(prefs.adjustedDynamicTypeSize(from: .accessibility3), .accessibility3)

        prefs.textSize = "large"
        XCTAssertEqual(prefs.adjustedDynamicTypeSize(from: .accessibility3), .accessibility4)
        XCTAssertEqual(prefs.adjustedDynamicTypeSize(from: .accessibility5), .accessibility5)

        prefs.textSize = "small"
        XCTAssertEqual(prefs.adjustedDynamicTypeSize(from: .accessibility3), .accessibility2)
        XCTAssertEqual(prefs.adjustedDynamicTypeSize(from: .xSmall), .xSmall)
    }

    func testBubbleMemoAndAttachmentCachesAreBoundedAndJournalScrollStateDoesNotInvalidateObservation() {
        XCTAssertEqual(BubbleMemo.cacheCountLimit, 4_000)
        let limits = Attachments.shared.thumbnailCacheLimits
        XCTAssertEqual(limits.count, 250)
        XCTAssertEqual(limits.bytes, 80 * 1024 * 1024)

        // BubbleMemo caches per (model, cardsVersion) and clears synchronously via BubbleMemo.clear().
        let dummy = Card(
            id: "memo-1",
            vaultId: "v1",
            updatedAt: 10,
            deleted: false,
            seq: 1,
            payload: ["type": "note", "title": "Memo", "content": Doc.fromText("Hello"), "tags": .array([])]
        )
        var builds = 0
        let first: Int = BubbleMemo.value(model, dummy, "test") { builds += 1; return 42 }
        let second: Int = BubbleMemo.value(model, dummy, "test") { builds += 1; return 99 }
        XCTAssertEqual(first, 42)
        XCTAssertEqual(second, 42)
        XCTAssertEqual(builds, 1)

        BubbleMemo.clear()
        let afterClear: Int = BubbleMemo.value(model, dummy, "test") { builds += 1; return 77 }
        XCTAssertEqual(afterClear, 77)
        XCTAssertEqual(builds, 2)

        // What may be nil is worked out the first time too, and a nil is kept.
        let progress: Int? = BubbleMemo.value(model, dummy, "maybe") { 5 }
        XCTAssertEqual(progress, 5)
        let none: Int? = BubbleMemo.value(model, dummy, "none") { builds += 1; return nil }
        let noneAgain: Int? = BubbleMemo.value(model, dummy, "none") { builds += 1; return 1 }
        XCTAssertNil(none)
        XCTAssertNil(noneAgain)
        XCTAssertEqual(builds, 3)

        // JournalScrollState must be non-observable so 60–120Hz scroll frame geometry mutations never re-run body.
        let scrollState = JournalScrollState()
        let invalidated = Mutex(false)
        withObservationTracking {
            _ = scrollState.streamOrigin
            _ = scrollState.viewportHeight
            _ = scrollState.isScrolling
        } onChange: {
            invalidated.withLock { $0 = true }
        }
        scrollState.streamOrigin = CGPoint(x: 0, y: -120)
        scrollState.viewportHeight = 800
        scrollState.isScrolling = true
        XCTAssertFalse(invalidated.withLock { $0 })
    }

    func testDeviceUnlockEnvelopeBindsToEncryptionKeyGenerationAndSurvivesPinRewrap() {
        let key = SymmetricKey(size: .bits256)
        let vaultV1 = FakeNotesHttpServer.makeVault(
            id: "v-bio",
            name: "Private",
            ownerId: "u1",
            lock: .pin,
            encryption: [
                "v": 1,
                "pin": ["salt": "s1", "wrapped": "w1"],
                "recovery": ["salt": "rs1", "wrapped": "rw1"],
            ]
        )
        let encoded = DeviceUnlock.encodeEncryptedKey(key, for: vaultV1)
        XCTAssertEqual(encoded.count, 68)
        XCTAssertNotNil(DeviceUnlock.decodeEncryptedKey(encoded, for: vaultV1))

        // Owner PIN rewrap changes `pin` wrapper while keeping the same AES key (`recovery` unchanged): still valid!
        var rewrappedPin = vaultV1
        rewrappedPin.encryption = [
            "v": 1,
            "pin": ["salt": "s2", "wrapped": "w2"],
            "recovery": ["salt": "rs1", "wrapped": "rw1"],
        ]
        XCTAssertNotNil(DeviceUnlock.decodeEncryptedKey(encoded, for: rewrappedPin))

        // Remote decrypt + re-encrypt creates a brand-new AES key (`recovery` changes): stale biometric key is rejected!
        var reEncrypted = vaultV1
        reEncrypted.encryption = [
            "v": 1,
            "pin": ["salt": "s3", "wrapped": "w3"],
            "recovery": ["salt": "rs2", "wrapped": "rw2"],
        ]
        XCTAssertNil(DeviceUnlock.decodeEncryptedKey(encoded, for: reEncrypted))
    }

    func testLockAllSynchronouslyStripsLockedCardsAndClearsTranslations() async throws {
        let account = server.snapshot().account
        let space = FakeNotesHttpServer.makeVault(id: "v-sync-strip-\(account.id)", name: "Secret Sync", ownerId: account.id)
        server.withState { $0.vaults.append(space) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(space.id) != nil }

        let saved = await model.save([Entry(kind: .note, title: "Confidential", content: Doc.fromText("Top secret"), tags: [])], SaveOptions(vaultId: space.id))
        guard case .saved(let ids, _) = saved, let cardId = ids.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(cardId) != nil }

        let targetVault = try XCTUnwrap(model.vault(space.id))
        _ = try await VaultEncryption(model: model).encrypt(targetVault, pin: "1357")
        try await NotesTestEnv.waitUntil { self.model.vault(space.id)?.isEncrypted == true }

        Translations.shared.seedLocal(
            cardId: cardId,
            source: "Top secret",
            pieces: ["機密"],
            from: "en",
            to: "zh-Hant",
            shown: true,
            auto: false,
            via: .device,
            keep: false
        )
        XCTAssertNotNil(Translations.shared.states[cardId])

        // Locking must strip locked cards synchronously BEFORE any async refresh yields!
        model.lockAll()
        XCTAssertNil(model.card(cardId))
        XCTAssertFalse(model.cards.contains(where: { $0.id == cardId }))
        XCTAssertNil(Translations.shared.states[cardId])
    }

    func testSyncRefreshesCardSeqAndClearsUnsyncedViaOnSyncedCallback() async throws {
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id)
        let saved = await model.save([Entry(kind: .note, title: "Sync seq check", content: Doc.fromText("Check seq"), tags: [])], SaveOptions(vaultId: vaultId))
        guard case .saved(let ids, _) = saved, let cardId = ids.first else { return XCTFail() }

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            guard let card = self.model.card(cardId) else { return false }
            return card.seq > 0 && !self.model.unsynced.contains(cardId)
        }
        let synced = try XCTUnwrap(model.card(cardId))
        XCTAssertGreaterThan(synced.seq, 0)
        XCTAssertFalse(model.unsynced.contains(cardId))
    }

    func testAttachmentKeeperResetClearsTrashAcrossAccountBoundary() {
        AttachmentKeeper.shared.reset()
        XCTAssertTrue(AttachmentKeeper.shared.trash.isEmpty)
    }
}
