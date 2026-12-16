import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class JournalAndEntryFlowTests: XCTestCase {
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

    func testSaveNoteAndTodoWithTagsToggleAndUndoRedo() async throws {
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id)
        let parsed = try XCTUnwrap(EntryParser.parseEntry("[] Buy oat milk #errands @tomorrow", today: model.today))
        let saved = await model.save([parsed], SaveOptions(vaultId: vaultId))
        guard case .saved(let ids, _) = saved, let todoId = ids.first else {
            return XCTFail("Expected saved todo")
        }
        try await NotesTestEnv.waitUntil { self.model.card(todoId) != nil }

        let todo = try XCTUnwrap(model.card(todoId))
        XCTAssertEqual(todo.type, .todo)
        XCTAssertEqual(todo.title, "Buy oat milk")
        XCTAssertFalse(todo.isDone)
        XCTAssertEqual(todo.tags.count, 1)

        // Complete todo and verify undo/redo.
        model.setDone(todo, true)
        try await NotesTestEnv.waitUntil { self.model.card(todoId)?.isDone == true }

        model.undo()
        try await NotesTestEnv.waitUntil { self.model.card(todoId)?.isDone == false }

        model.redo()
        try await NotesTestEnv.waitUntil { self.model.card(todoId)?.isDone == true }
    }

    func testPinInSharedSpaceWritesUndoableServiceLineAndServiceCardCanRestore() async throws {
        let account = server.snapshot().account
        let sharedVault = FakeNotesHttpServer.makeVault(
            id: "v-shared-\(account.id)",
            name: "Family",
            ownerId: account.id,
            members: 3
        )
        server.withState { $0.vaults.append(sharedVault) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(sharedVault.id) != nil }

        let entry = Entry(kind: .note, title: "", content: Doc.fromText("Dinner at 7"), tags: [])
        let saved = await model.save([entry], SaveOptions(vaultId: sharedVault.id))
        guard case .saved(let ids, _) = saved, let noteId = ids.first else {
            return XCTFail("Expected saved note")
        }
        try await NotesTestEnv.waitUntil { self.model.card(noteId) != nil }
        let note = try XCTUnwrap(model.card(noteId))

        // Pinning in a shared space writes a service: "pinned" card in the same undo group.
        model.pin([note], true)
        try await NotesTestEnv.waitUntil {
            self.model.card(noteId)?.pinnedAt != nil &&
                self.model.index.live.contains(where: { $0.vaultId == sharedVault.id && $0.serviceKind == .pinned })
        }

        let pinLine = try XCTUnwrap(model.index.live.first { $0.vaultId == sharedVault.id && $0.serviceKind == .pinned })
        XCTAssertFalse(pinLine.isBlank)
        XCTAssertFalse(model.canEdit(pinLine))
        XCTAssertFalse(model.canWrite(pinLine))
        XCTAssertFalse(model.canPin(pinLine))
        XCTAssertTrue(model.canRestore(pinLine))

        // Trash the service line and verify canRestore allows restoring it cleanly.
        model.trash([pinLine.id])
        try await NotesTestEnv.waitUntil { self.model.index.trash.contains(where: { $0.id == pinLine.id }) }
        let trashed = try XCTUnwrap(model.index.trash.first { $0.id == pinLine.id })
        XCTAssertTrue(model.canRestore(trashed))

        try await model.repo.setDeleted(pinLine.id, false)
        await model.caughtUp()
        try await NotesTestEnv.waitUntil { self.model.index.live.contains(where: { $0.id == pinLine.id }) }

        // Undo the pin (after restoring) or pin another card and verify single-action undo removes both pin + service line.
        let note2Res = await model.save([Entry(kind: .note, title: "", content: Doc.fromText("Bring dessert"), tags: [])], SaveOptions(vaultId: sharedVault.id))
        guard case .saved(let ids2, _) = note2Res, let id2 = ids2.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(id2) != nil }
        let note2 = try XCTUnwrap(model.card(id2))
        model.pin([note2], true)
        try await NotesTestEnv.waitUntil {
            self.model.card(id2)?.pinnedAt != nil &&
                self.model.index.live.contains(where: { $0.replyTo?.id == id2 && $0.serviceKind == .pinned })
        }
        model.undo()
        try await NotesTestEnv.waitUntil {
            self.model.card(id2)?.pinnedAt == nil &&
                !self.model.index.live.contains(where: { $0.replyTo?.id == id2 && $0.serviceKind == .pinned })
        }
    }

    func testAuthorNamesScopedPerSpaceAndUnreadCountsTrackOtherMembers() async throws {
        let account = server.snapshot().account
        let spaceA = FakeNotesHttpServer.makeVault(id: "v-space-a-\(account.id)", name: "Team A", ownerId: account.id, members: 3)
        let spaceB = FakeNotesHttpServer.makeVault(id: "v-space-b-\(account.id)", name: "Team B", ownerId: account.id, members: 2)
        server.withState { s in
            s.vaults.append(contentsOf: [spaceA, spaceB])
            s.seq += 1
            s.records["msg-a-1"] = CardRecord(
                id: "msg-a-1", vault_id: spaceA.id, updated_at: 2_000, deleted: false, seq: s.seq,
                payload: #"{"type":"note","title":"","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hi from Alice"}]}]},"tags":[],"createdAt":2000,"author":{"id":"u-alice","name":"Alice"}}"#
            )
            s.seq += 1
            s.records["msg-b-1"] = CardRecord(
                id: "msg-b-1", vault_id: spaceB.id, updated_at: 3_000, deleted: false, seq: s.seq,
                payload: #"{"type":"note","title":"","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hi from Bob"}]}]},"tags":[],"createdAt":3000,"author":{"id":"u-bob","name":"Bob"}}"#
            )
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.card("msg-a-1") != nil && self.model.card("msg-b-1") != nil
        }

        // Per-space author names must NOT leak names from other spaces.
        let namesA = model.authorNames(in: spaceA.id)
        XCTAssertEqual(namesA["u-alice"], "Alice")
        XCTAssertNil(namesA["u-bob"])
        let namesB = model.authorNames(in: spaceB.id)
        XCTAssertEqual(namesB["u-bob"], "Bob")
        XCTAssertNil(namesB["u-alice"])

        // Unread counts and markVaultSeen.
        XCTAssertEqual(model.unreadCount(for: spaceA), 1)
        XCTAssertEqual(model.otherAuthorsCount(in: spaceA.id), 1)
        model.markVaultSeen(spaceA.id, at: 2_000)
        XCTAssertEqual(model.unreadCount(for: spaceA), 0)
    }

    func testArchiveTemplateAndViewOnlyGuard() async throws {
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id)
        let saved = await model.save([Entry(kind: .note, title: "", content: Doc.fromText("Weekly checklist"), tags: [])], SaveOptions(vaultId: vaultId))
        guard case .saved(let ids, _) = saved, let cardId = ids.first else { return XCTFail() }
        try await NotesTestEnv.waitUntil { self.model.card(cardId) != nil }
        let card = try XCTUnwrap(model.card(cardId))

        model.saveAsTemplate(card)
        try await NotesTestEnv.waitUntil { self.model.index.live.contains(where: { $0.template && $0.id != cardId }) }

        model.archive([cardId], true)
        try await NotesTestEnv.waitUntil { self.model.card(cardId)?.archived == true }
        model.archive([cardId], false)
        try await NotesTestEnv.waitUntil { self.model.card(cardId)?.archived == false }

        model.viewOnly = true
        let blocked = await model.save([Entry(kind: .note, title: "", content: Doc.fromText("Blocked"), tags: [])], SaveOptions(vaultId: vaultId))
        if case .nothing = blocked {} else { XCTFail("Expected save to be blocked in view-only mode") }
        XCTAssertFalse(model.canEdit(card))
        model.viewOnly = false
    }
}

@MainActor
final class BottomPinStateTests: XCTestCase {
    /// One frame of a 1200pt chat stream: `d` from the bottom in a viewport `v` tall.
    private func step(_ state: BottomPinState, d: CGFloat, v: CGFloat, scrolling: Bool = false) -> Bool {
        state.step(
            metrics: BottomPinMetrics(distanceFromBottom: d, contentHeight: 1200, visibleHeight: v),
            chat: true, settled: true, isScrolling: scrolling, tolerance: 44, minGrowth: 4
        )
    }

    func testBottomPinStateHandlesMultiFrameKeyboardShrink() {
        let state = BottomPinState()
        // First layout, at the bottom: nothing to pin yet.
        XCTAssertFalse(step(state, d: 0, v: 700))
        XCTAssertTrue(state.pinnedToBottom)

        // Two frames of a keyboard animation shrink the viewport before the deferred scroll catches up.
        XCTAssertTrue(step(state, d: 120, v: 580))
        XCTAssertTrue(state.pinnedToBottom)
        XCTAssertTrue(step(state, d: 240, v: 460))
        XCTAssertTrue(state.pinnedToBottom)

        // The deferred scroll reaches the bottom: pendingDelta clears.
        XCTAssertFalse(step(state, d: 0, v: 460))
        XCTAssertEqual(state.pendingDelta, 0)

        // Scrolled away by the user: a later keyboard shrink must not pull the stream back down.
        XCTAssertFalse(step(state, d: 300, v: 460, scrolling: true))
        XCTAssertFalse(state.pinnedToBottom)
        XCTAssertFalse(step(state, d: 380, v: 380))
    }
}
