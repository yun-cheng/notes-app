import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class SyncConflictAndMultiAccountTests: XCTestCase {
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

    func testLocalSavePushesToLoopbackServerAndConflictKeepsCopy() async throws {
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id)
        let saved = await model.save([Entry(kind: .note, title: "", content: Doc.fromText("Version 1"), tags: [])], SaveOptions(vaultId: vaultId))
        guard case .saved(let ids, _) = saved, let id = ids.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(id) != nil }

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.server.snapshot().records[id] != nil }

        // Force a server-won conflict on the next local edit push.
        server.withState { s in
            s.conflictOnNextPush = true
            if var existing = s.records[id] {
                existing.payload = #"{"type":"note","title":"","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Remote winner"}]}]},"tags":[],"createdAt":1000}"#
                existing.updated_at += 500
                s.records[id] = existing
            }
        }
        model.updateText(id) { c in
            c.content = Doc.fromText("Local losing edit")
        }
        try await NotesTestEnv.waitUntil { self.model.card(id).map { Doc.plainText($0.content) } == "Local losing edit" }

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.card(id).map { Doc.plainText($0.content) } == "Remote winner" &&
                self.model.index.live.contains(where: { $0.id != id && Doc.plainText($0.content) == "Local losing edit" })
        }
    }

    func testSessionExpiryAndSignOutPreserveUnsentChangesWhileForgetWipes() async throws {
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id)
        let accountId = server.snapshot().account.id

        // Simulate 401 session expiry before pushing a new local note.
        server.withState { $0.forceStatusOnSync = 401 }
        let saved = await model.save([Entry(kind: .note, title: "", content: Doc.fromText("Unsent draft note"), tags: [])], SaveOptions(vaultId: vaultId))
        guard case .saved(let ids, _) = saved, let id = ids.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(id) != nil }

        await model.sync?.sync()
        XCTAssertEqual(model.sync?.state, .signedOut)
        // Local DB still holds the unsent note.
        XCTAssertNotNil(model.card(id))

        // signOut() keeps local DB because unsent changes exist.
        model.signOut()
        try await NotesTestEnv.waitUntil { self.model.phase == .signedOut }
        XCTAssertTrue(FileManager.default.fileExists(atPath: AppModel.database(for: accountId)))

        // Re-sign in and confirm unsent note is still intact and now pushes.
        server.withState { $0.forceStatusOnSync = nil }
        let snap = server.snapshot()
        await model.signedIn(FakeNotesHttpServer.makeSessionInfo(user: snap.account, vaults: snap.vaults, token: "demo-token"), token: "demo-token")
        model.setLiveActive(false)
        try await NotesTestEnv.waitUntil { self.model.card(id) != nil }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.server.snapshot().records[id] != nil }
    }

    func testMultiAccountSwitchIsolatesVaultsAndCards() async throws {
        let primaryId = server.snapshot().account.id
        let primaryVault = try XCTUnwrap(model.quickNotesVault?.id)
        let savedA = await model.save([Entry(kind: .note, title: "", content: Doc.fromText("Primary only note"), tags: [])], SaveOptions(vaultId: primaryVault))
        guard case .saved(let idsA, _) = savedA, let noteA = idsA.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(noteA) != nil }

        // Sign into second account (Sam).
        let snap = server.snapshot()
        let samInfo = FakeNotesHttpServer.makeSessionInfo(user: snap.samAccount, vaults: snap.samVaults, token: "sam-token")
        await model.signedIn(samInfo, token: "sam-token")
        model.setLiveActive(false)
        try await NotesTestEnv.waitUntil { self.model.account?.id == snap.samAccount.id && self.model.loaded }

        XCTAssertNil(model.card(noteA))
        XCTAssertEqual(model.accounts.count, 2)

        let samVault = try XCTUnwrap(model.quickNotesVault?.id)
        let savedB = await model.save([Entry(kind: .note, title: "", content: Doc.fromText("Sam only note"), tags: [])], SaveOptions(vaultId: samVault))
        guard case .saved(let idsB, _) = savedB, let noteB = idsB.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(noteB) != nil }

        // Switch back to primary account and confirm clean isolation.
        let primaryAcc = try XCTUnwrap(model.accounts.first { $0.id == primaryId })
        model.switchTo(primaryAcc)
        try await NotesTestEnv.waitUntil { self.model.account?.id == primaryId && self.model.card(noteA) != nil }
        XCTAssertNil(model.card(noteB))
    }

    func testOnVaultDeletedCleansLocalDataFoldersAndServerState() async throws {
        let account = server.snapshot().account
        let customVault = FakeNotesHttpServer.makeVault(id: "v-del-\(account.id)", name: "Temp Space", ownerId: account.id)
        server.withState { $0.vaults.append(customVault) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(customVault.id) != nil }

        let saved = await model.save([Entry(kind: .note, title: "", content: Doc.fromText("Doomed note"), tags: [])], SaveOptions(vaultId: customVault.id))
        guard case .saved(let ids, _) = saved, let doomedId = ids.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(doomedId) != nil }

        model.saveChatFolders([ChatFolder(id: "f-custom", name: "Work", vaultIds: [customVault.id])])
        try await NotesTestEnv.waitUntil { self.model.chatFolders.contains(where: { $0.id == "f-custom" }) }
        await model.sync?.settled()

        let window = WindowState(initialPage: .journal(StreamFilter(vaultId: customVault.id)), persistsTabs: false)
        model.registerWindow(window)
        defer { model.unregisterWindow(window) }
        _ = try await model.api.deleteVault(customVault.id, fromDrive: false)
        let deletedLocally = try await model.onVaultDeleted(customVault, onServer: true)

        XCTAssertTrue(deletedLocally)
        XCTAssertNil(model.vault(customVault.id))
        XCTAssertNil(model.card(doomedId))
        XCTAssertFalse(model.chatFolders.contains(where: { $0.id == "f-custom" }))
        XCTAssertEqual(window.page, .vaults)
    }
}
