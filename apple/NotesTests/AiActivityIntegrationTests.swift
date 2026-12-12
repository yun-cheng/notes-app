import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class AiActivityIntegrationTests: XCTestCase {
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

    func testAiActivityFetchAndInlineUndoCardAndSetting() async throws {
        let vaultId = "vault-\(model.accountId)"
        let beforePayload = #"{"type":"note","title":"Before AI","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Before AI"}]}]},"tags":[],"createdAt":1000}"#
        let afterPayload = #"{"type":"note","title":"After AI","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"After AI"}]}]},"tags":[],"createdAt":1000}"#

        server.withState { s in
            s.seq += 1
            s.records["c-ai-1"] = CardRecord(
                id: "c-ai-1",
                vault_id: vaultId,
                updated_at: 2_000,
                deleted: false,
                seq: s.seq,
                payload: afterPayload
            )
            let cardAct = AiCardActivityItem(
                id: "v:10",
                at: 2_000,
                via: "Claude",
                action: .edited,
                card_id: "c-ai-1",
                version_id: 10,
                vault_id: vaultId,
                vault_name: "Personal",
                title: "After AI",
                card_type: "note",
                deleted: false,
                locked: false,
                undo: AiCardUndoData(
                    started_at: 1_900,
                    after_payload: afterPayload,
                    after_deleted: false,
                    before: RecentVersion.Before(payload: beforePayload, deleted: false)
                )
            )
            let settingAct = AiSettingActivityItem(
                id: "s:20",
                at: 2_500,
                via: "Claude",
                change: SettingsChange(
                    id: "s:20",
                    at: 2_500,
                    scope: "vault",
                    vault_id: vaultId,
                    vault_name: "Personal",
                    user_id: s.account.id,
                    actor_id: s.account.id,
                    actor_name: s.account.name,
                    via: "Claude",
                    field: "name",
                    before: .string("Original Name"),
                    after: .string("Personal")
                ),
                is_latest: true
            )
            s.aiActivityResponse = AiActivityResponse(
                items: [.card(cardAct), .setting(settingAct)],
                counts_7d: ["Claude": 2]
            )
        }

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.card("c-ai-1")?.title == "After AI" }

        // Summary mode (`limit: 0`) returns counts without items.
        let summary = try await model.api.aiActivity(limit: 0)
        XCTAssertEqual(summary.counts_7d["Claude"], 2)
        XCTAssertTrue(summary.items.isEmpty)

        // Detailed mode returns card & setting items; undo card via repo.takeBack.
        let full = try await model.api.aiActivity(app: "Claude", limit: 20)
        XCTAssertEqual(full.items.count, 2)

        guard case .card(let cardItem) = full.items[0],
              let recent = cardItem.toRecentVersion(),
              let change = model.repo.syncedChange(recent) else {
            return XCTFail("Expected decodable AI card change")
        }
        let tookBack = try await model.repo.takeBack(change)
        XCTAssertTrue(tookBack)
        await model.caughtUp()
        XCTAssertEqual(model.card("c-ai-1")?.title, "Before AI")

        // Inline undo setting via AppModel.revertSettingsChange.
        guard case .setting(let settingItem) = full.items[1] else {
            return XCTFail("Expected AI setting item")
        }
        try await model.revertSettingsChange(settingItem.change)
        await model.caughtUp()
        XCTAssertEqual(model.vault(vaultId)?.name, "Original Name")
    }
}
