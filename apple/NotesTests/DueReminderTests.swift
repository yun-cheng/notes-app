import NotesKit
@testable import Notes
import XCTest

@MainActor
final class DueReminderTests: XCTestCase {
    func testADueReminderIsSaidThoughItIsRefreshedAwayMeanwhile() async throws {
        let server = try FakeNotesHttpServer()
        let model = try await NotesTestEnv.startSignedIn(server: server)
        let vaultId = try XCTUnwrap(server.snapshot().vaults.first?.id)
        let reminder = EntryReminderItem(id: "r-1", cardId: "c-1", vaultId: vaultId, userId: server.snapshot().account.id, remindAt: 1000, title: "Water the plants")
        server.withState { $0.reminders = [reminder]; $0.holdsDue = true }

        model.entryReminders.setActive(true, model: model)
        model.entryReminders.refresh(model: model)
        // The server has cleared it, and its answer is on the way.
        try await NotesTestEnv.waitUntil { server.snapshot().reminders.isEmpty }
        model.entryReminders.refresh(model: model)
        try await NotesTestEnv.waitUntil { model.entryReminders.reminders.isEmpty }
        server.withState { $0.holdsDue = false }

        try await NotesTestEnv.waitUntil { model.toast?.message == "Reminder: Water the plants" }
        await NotesTestEnv.tearDown(model: model, server: server)
    }
}
