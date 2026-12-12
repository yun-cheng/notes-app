import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class InvitesAndAliasesIntegrationTests: XCTestCase {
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

    func testInviteLinkCreateRevokeAndAnonymousJoinStampsAlias() async throws {
        let acctId = model.accountId
        let team = FakeNotesHttpServer.makeVault(id: "v-inv-\(acctId)", name: "Book Club", ownerId: acctId, members: 2)
        server.withState { s in
            s.vaults.append(team)
            s.joinPreviewsByToken["tok_anon_1"] = InviteLinkPreview(
                vaultName: "Anonymous Lounge",
                inviterName: "Sam",
                role: .editor,
                allowAnonymous: true,
                suggestedAlias: "Blue Otter",
                encrypted: false,
                membersNeedPin: false,
                membersCount: 3
            )
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(team.id) != nil }

        // Create and revoke an invite link.
        let created = try await model.api.createVaultInviteLink(team.id, role: .editor, expiresInDays: 7, maxUses: 5, allowAnonymous: true)
        XCTAssertTrue(created.link.allowAnonymous)
        XCTAssertEqual(created.links.count, 1)

        let afterRevoke = try await model.api.revokeVaultInviteLink(team.id, token: created.link.token)
        XCTAssertTrue(afterRevoke.isEmpty)

        // Preview and accept an anonymous invite link.
        let preview = try await model.api.previewInviteLink(token: "tok_anon_1")
        XCTAssertEqual(preview.vaultName, "Anonymous Lounge")
        XCTAssertTrue(preview.allowAnonymous)

        let joined = try await model.api.acceptInviteLink(token: "tok_anon_1", anonymous: true, alias: "Cedar Owl")
        XCTAssertEqual(joined.alias, "Cedar Owl")
        XCTAssertEqual(joined.aliasId, "anon:tok_anon_1")

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(joined.vaultId) != nil }

        // Writing a note into the anonymously-joined space stamps the alias, never real name/email/picture.
        let parsed = try XCTUnwrap(EntryParser.parseEntry("Hello @BlueOtter!", today: model.today))
        let res = await model.save([parsed], SaveOptions(vaultId: joined.vaultId))
        guard case .saved(let ids, _) = res, let cardId = ids.first else {
            return XCTFail("Expected saved entry in anonymous space")
        }
        try await NotesTestEnv.waitUntil { self.model.card(cardId) != nil }
        let saved = try XCTUnwrap(model.card(cardId))
        XCTAssertEqual(saved.author?.id, "anon:tok_anon_1")
        XCTAssertEqual(saved.author?.name, "Cedar Owl")
        XCTAssertNil(saved.author?.picture)
    }

    func testCopyDirectEntryLinkToastScope() async throws {
        let personalId = "vault-\(model.accountId)"
        let card = try await model.repo.createNote(title: "Direct link note", content: Doc.fromText("Direct link note"), vaultId: personalId)
        await model.caughtUp()
        model.copyEntryLink(card)
        XCTAssertTrue(model.toast?.message.contains("only you can open it") == true)
    }
}
