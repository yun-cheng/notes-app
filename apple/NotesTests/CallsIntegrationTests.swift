import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class CallsIntegrationTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
    }

    override func tearDown() async throws {
        model.calls.reset()
        if let model, let server {
            await NotesTestEnv.tearDown(model: model, server: server)
        }
    }

    func testStartInviteLinkCallCreateInviteFetchPublicAndRecordHistoryCard() async throws {
        let vault = try XCTUnwrap(model.quickNotesVault ?? model.vaults.first)

        // Starting a call in a solo space automatically creates an invite link.
        await model.calls.startCall(in: vault, kind: .voice, model: model)
        let active = try XCTUnwrap(model.calls.currentCall)
        XCTAssertEqual(active.vaultId, vault.id)
        XCTAssertEqual(active.kind, .voice)
        let token = try XCTUnwrap(active.inviteToken)

        // Public guest endpoint previews the active call without exposing space internals.
        let pub = try await model.api.fetchPublicCall(token: token)
        XCTAssertEqual(pub.call.id, active.id)
        XCTAssertEqual(pub.call.hostName, model.account?.name)
        XCTAssertFalse(pub.iceServers.isEmpty)

        // Active calls polling reflects the live session in this space.
        await model.calls.refreshActiveCalls(model: model)
        XCTAssertEqual(model.calls.activeCall(inVault: vault.id)?.id, active.id)

        // Leaving ends the call and writes a deterministic structured CallInfo card.
        await model.calls.leaveCall(model: model)
        XCTAssertNil(model.calls.currentCall)

        let cardId = Calls.cardId(for: active.id)
        try await NotesTestEnv.waitUntil { self.model.card(cardId) != nil }
        let card = try XCTUnwrap(model.card(cardId))
        XCTAssertEqual(card.call?.kind, .voice)
        XCTAssertEqual(card.call?.callId, active.id)
        XCTAssertEqual(card.call?.outcome, .cancelled)
    }

    func testCanShowVoiceRoomRule() throws {
        var solo = try XCTUnwrap(model.quickNotesVault ?? model.vaults.first)
        solo.members = 1
        var shared = solo
        shared.members = 2

        // With no room live, only shared spaces with Meetings on can start one.
        XCTAssertFalse(model.calls.canShowVoiceRoom(for: solo, meetingsEnabled: true))
        XCTAssertFalse(model.calls.canShowVoiceRoom(for: solo, meetingsEnabled: false))
        XCTAssertTrue(model.calls.canShowVoiceRoom(for: shared, meetingsEnabled: true))
        XCTAssertFalse(model.calls.canShowVoiceRoom(for: shared, meetingsEnabled: false))

        // A live or joined room stays reachable regardless of space type or the Meetings flag.
        XCTAssertTrue(CallController.canShowVoiceRoom(isShared: false, meetingsEnabled: false, hasActiveRoom: true, inThisRoom: false))
        XCTAssertTrue(CallController.canShowVoiceRoom(isShared: false, meetingsEnabled: false, hasActiveRoom: false, inThisRoom: true))
    }

    func testLockedVaultBlocksCallStartAndGreenRoom() async throws {
        let account = server.snapshot().account
        let lockedVault = FakeNotesHttpServer.makeVault(
            id: "v-call-locked-\(account.id)",
            name: "Private Vault",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("1111"),
            hidden: false,
            members: 2
        )
        server.withState { $0.vaults.append(lockedVault) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.vault(lockedVault.id) != nil
        }
        let vault = try XCTUnwrap(model.vault(lockedVault.id))
        XCTAssertTrue(model.lockedVaults.contains(vault.id))

        model.calls.setAppActive(true, model: model)
        model.calls.openGreenRoom(.start(vault: vault, kind: .voice))
        XCTAssertNil(model.calls.greenRoom)

        await model.calls.startCall(in: vault, kind: .voice, model: model)
        XCTAssertNil(model.calls.currentCall)

        await model.calls.startVoiceRoom(in: vault, model: model)
        XCTAssertNil(model.calls.currentCall)
    }
}
