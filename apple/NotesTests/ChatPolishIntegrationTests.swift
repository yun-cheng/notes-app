import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

#if os(iOS)
import UIKit
#else
import AppKit
#endif

@MainActor
final class ChatPolishIntegrationTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!
    private var window: WindowState!

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
        window = WindowState(persistsTabs: false)
        window.bind(to: model)
        window.attach(to: model)
    }

    override func tearDown() async throws {
        window?.detach()
        window = nil
        if let model, let server {
            await NotesTestEnv.tearDown(model: model, server: server)
        }
    }

    func testSyncedReadStateAndManualUnreadAcrossDrafts() async throws {
        let acctId = model.accountId
        let sharedVault = FakeNotesHttpServer.makeVault(
            id: "v-team-\(acctId)",
            name: "Team Chat",
            ownerId: acctId,
            members: 2,
            createdAt: 2_000
        )
        server.withState { s in
            s.vaults.append(sharedVault)
            s.seq += 1
            s.records["c-sam-1"] = CardRecord(
                id: "c-sam-1",
                vault_id: sharedVault.id,
                updated_at: 5_000,
                deleted: false,
                seq: s.seq,
                payload: #"{"type":"note","title":"Hey from Sam","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hey from Sam"}]}]},"tags":[],"createdAt":5000,"author":{"id":"acct-sam","name":"Sam"}}"#
            )
        }

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.vault(sharedVault.id) != nil && self.model.card("c-sam-1") != nil
        }

        let personal = try XCTUnwrap(model.vault("vault-\(acctId)"))
        let team = try XCTUnwrap(model.vault(sharedVault.id))

        // Initially Sam's message makes Team Chat show 1 unread; Personal shows 0.
        XCTAssertEqual(model.unreadCount(for: team), 1)
        XCTAssertEqual(model.unreadCount(for: personal), 0)

        // Marking Team Chat seen clears its badge and pushes a `seen` draft to the server.
        model.markVaultSeen(team.id, at: 5_000)
        XCTAssertEqual(model.unreadCount(for: team), 0)
        await Drafts.shared.send()

        let pushedSeen = server.snapshot().drafts["seen:\(team.id)"]
        XCTAssertEqual(pushedSeen?.value?["at"]?.intValue, 5_000)

        // Marking Personal unread sets badge to 1 even with no other-member messages.
        model.markVaultUnread(personal.id)
        XCTAssertTrue(model.isVaultManuallyUnread(personal.id))
        XCTAssertEqual(model.unreadCount(for: personal), 1)

        // Another device sends a `seen` draft marking Team Chat unread -> sync merges it live.
        server.withState { s in
            s.draftClock += 10
            s.drafts["seen:\(team.id)"] = ServerAPI.ServerDraft(
                kind: "seen",
                key: team.id,
                value: .object(["at": .int(5_000), "unread": .bool(true)]),
                at: s.draftClock
            )
        }
        await Drafts.shared.sync()
        XCTAssertTrue(model.isVaultManuallyUnread(team.id))
        XCTAssertEqual(model.unreadCount(for: team), 1)
    }

    func testQuoteReplyPersistenceAndWindowState() async throws {
        let vaultId = "vault-\(model.accountId)"
        let orig = try await model.repo.createNote(
            title: "Long discussion about lunch plans tomorrow",
            content: Doc.fromText("Long discussion about lunch plans tomorrow"),
            vaultId: vaultId,
            extra: ["author": CardAuthor(id: "acct-sam", name: "Sam").json]
        )
        await model.caughtUp()

        window.startReply(to: orig, quote: "  lunch\n  plans  ")
        XCTAssertEqual(window.replyingTo?.card.id, orig.id)
        XCTAssertEqual(window.replyingTo?.quote, "lunch plans")

        let replyMeta = CardReply.of(orig, quote: window.replyingTo?.quote)
        let saved = try await model.repo.createNote(
            title: "Sounds great!",
            content: Doc.fromText("Sounds great!"),
            vaultId: vaultId,
            extra: ["replyTo": replyMeta.json]
        )
        await model.caughtUp()

        let loaded = try XCTUnwrap(model.card(saved.id))
        XCTAssertEqual(loaded.replyTo?.id, orig.id)
        XCTAssertEqual(loaded.replyTo?.quote, "lunch plans")
        XCTAssertEqual(loaded.replyTo?.displaySnippet(live: orig), "“lunch plans”")
    }

    func testForwardEntriesCopiesAttachmentsPreservesFieldsAndUndoes() async throws {
        let acctId = model.accountId
        let personalId = "vault-\(acctId)"
        let destVault = FakeNotesHttpServer.makeVault(
            id: "v-dest-\(acctId)",
            name: "Destination",
            ownerId: acctId,
            members: 2,
            createdAt: 3_000
        )
        let sampleJpeg = makeTinyJPEG()
        server.withState { s in
            s.vaults.append(destVault)
            s.attachments["src-photo-1"] = sampleJpeg
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(destVault.id) != nil }

        let photoDoc: JSONValue = [
            "type": "doc",
            "content": [
                ["type": "paragraph", "content": [["type": "text", "text": "Look at this"]]],
                ["type": "photo", "attrs": ["id": "src-photo-1", "tgFileId": "tg-old"]],
            ],
        ]
        let note = try await model.repo.createNote(
            title: "Look at this",
            content: photoDoc,
            vaultId: personalId,
            extra: ["author": CardAuthor(id: "acct-sam", name: "Sam").json]
        )
        let todo = try await model.repo.createTodo(
            title: "Buy coffee",
            due: "2026-12-20",
            dueTime: "09:30",
            repeat: Repeat(unit: .week, every: 1),
            content: Doc.fromText("Buy coffee"),
            vaultId: personalId,
            done: false,
            waiting: true
        )
        await model.caughtUp()

        let dest = try XCTUnwrap(model.vault(destVault.id))
        let forwarded = await model.forwardEntries([todo, note], to: dest, window: window)
        XCTAssertEqual(forwarded.count, 2)

        let fwdNote = try XCTUnwrap(forwarded.first { $0.type == .note })
        let fwdTodo = try XCTUnwrap(forwarded.first { $0.type == .todo })

        XCTAssertEqual(fwdNote.vaultId, dest.id)
        XCTAssertEqual(fwdNote.forwardedFrom, "Sam")
        // Photo attachment must be re-copied under a new ID and tgFileId stripped for non-Telegram dest.
        let newPhotoIds = Doc.photoIds(fwdNote.content)
        XCTAssertEqual(newPhotoIds.count, 1)
        XCTAssertNotEqual(newPhotoIds[0], "src-photo-1")
        let photoNode = fwdNote.content["content"]?.arrayValue?.last
        XCTAssertNil(photoNode?["attrs"]?["tgFileId"])

        // Todo fields preserved; attribution falls back to source vault name when author is absent.
        XCTAssertEqual(fwdTodo.vaultId, dest.id)
        XCTAssertEqual(fwdTodo.due, "2026-12-20")
        XCTAssertEqual(fwdTodo.dueTime, "09:30")
        XCTAssertEqual(fwdTodo.waiting, true)
        XCTAssertEqual(fwdTodo.`repeat`, Repeat(unit: .week, every: 1))
        XCTAssertEqual(fwdTodo.forwardedFrom, "Personal")

        // Toast offers Open action + Undo.
        XCTAssertEqual(model.toast?.undo, true)
        XCTAssertEqual(model.toast?.action?.name, "Open")
        model.toast?.action?.run()
        XCTAssertEqual(window.page.spaceVaultId, dest.id)

        // Single Undo removes both forwarded copies cleanly.
        model.undo()
        try await NotesTestEnv.waitUntil {
            (self.model.card(fwdNote.id)?.deleted ?? true) && (self.model.card(fwdTodo.id)?.deleted ?? true)
        }
    }

    private func makeTinyJPEG() -> Data {
        #if os(iOS)
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8))
        let img = renderer.image { ctx in
            UIColor.systemBlue.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }
        return img.jpegData(compressionQuality: 0.8) ?? Data()
        #else
        let img = NSImage(size: NSSize(width: 8, height: 8))
        img.lockFocus()
        NSColor.systemBlue.setFill()
        NSRect(x: 0, y: 0, width: 8, height: 8).fill()
        img.unlockFocus()
        guard let tiff = img.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let data = rep.representation(using: .jpeg, properties: [:]) else { return Data() }
        return data
        #endif
    }
}
