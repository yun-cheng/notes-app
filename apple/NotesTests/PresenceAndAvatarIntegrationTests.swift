import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class PresenceAndAvatarIntegrationTests: XCTestCase {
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

    func testCustomAvatarAndPrivacyToggles() async throws {
        // Default privacy starts on.
        let initial = await model.presence.loadPrivacy(model: model)
        XCTAssertEqual(initial?.shareOnline, true)
        XCTAssertEqual(initial?.shareRead, true)

        // Setting a custom emoji avatar updates model.account.picture immediately.
        let updated = try await model.presence.updateAvatar("🦊", model: model)
        XCTAssertEqual(updated.avatar, "🦊")
        XCTAssertEqual(model.account?.picture, "🦊")

        // Resetting clears the custom avatar.
        let reset = try await model.presence.updateAvatar(nil, model: model)
        XCTAssertNil(reset.avatar)
        XCTAssertNil(model.account?.picture)

        // Toggling shareOnline off clears onlineVaultIds and persists on server.
        server.withState { $0.onlineVaultIds = ["v-shared"] }
        await model.presence.refreshOnlineSpaces(model: model)
        XCTAssertTrue(model.presence.onlineVaultIds.contains("v-shared"))

        let priv = try await model.presence.updatePrivacy(shareOnline: false, shareRead: false, model: model)
        XCTAssertFalse(priv.shareOnline)
        XCTAssertFalse(priv.shareRead)
        XCTAssertTrue(model.presence.onlineVaultIds.isEmpty)
    }

    func testSpacePresencePollingReadReceiptAndTyping() async throws {
        let acctId = model.accountId
        let shared = FakeNotesHttpServer.makeVault(id: "v-chat-\(acctId)", name: "Duo", ownerId: acctId, members: 2)
        server.withState { s in
            s.vaults.append(shared)
            s.onlineVaultIds = [shared.id]
            s.presenceByVault[shared.id] = SpacePresenceResponse(
                shareOnline: true,
                shareRead: true,
                members: [
                    SpaceMemberPresence(id: acctId, name: "Me", isYou: true, online: true),
                    SpaceMemberPresence(id: "acct-sam", name: "Sam", online: true, readAt: 8_000),
                ],
                typing: [SpaceTypingUser(id: "acct-sam", name: "Sam")]
            )
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(shared.id) != nil }

        // Retaining space while live/foreground polls presence and populates members + typing + online dot.
        model.setLiveActive(true)
        defer { model.setLiveActive(false) }
        model.presence.retainSpace(shared.id, model: model)
        defer { model.presence.releaseSpace(shared.id) }
        try await NotesTestEnv.waitUntil { self.model.presence.presence(for: shared.id) != nil }

        let p = try XCTUnwrap(model.presence.presence(for: shared.id))
        XCTAssertEqual(p.typing.map(\.name), ["Sam"])
        XCTAssertTrue(model.presence.onlineVaultIds.contains(shared.id))
        XCTAssertEqual(Presence.seenBy(createdAt: 7_500, members: p.members).map(\.name), ["Sam"])

        // Reporting read is monotonic and reaches the server.
        model.presence.reportRead(vaultId: shared.id, at: 9_000, model: model)
        model.presence.reportRead(vaultId: shared.id, at: 8_000, model: model)
        try await NotesTestEnv.waitUntil { self.server.snapshot().reportedReadByVault[shared.id] == 9_000 }

        // Typing sends true then stopTyping sends false.
        model.presence.noteTyping(vaultId: shared.id, hasText: true, model: model)
        try await NotesTestEnv.waitUntil { self.server.snapshot().typingEvents.contains { $0.vaultId == shared.id && $0.typing } }
        model.presence.stopTyping(model: model)
        try await NotesTestEnv.waitUntil { self.server.snapshot().typingEvents.contains { $0.vaultId == shared.id && !$0.typing } }
    }
}
