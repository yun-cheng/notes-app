import NotesKit
@testable import Notes
import XCTest

@MainActor
final class DraftSendTests: XCTestCase {
    /// Nothing else sends it here: no sync runs, and the box isn't left.
    func testADraftIsSentAMomentAfterTyping() async throws {
        let server = try FakeNotesHttpServer()
        let model = try await NotesTestEnv.startSignedIn(server: server)
        let key = try XCTUnwrap(server.snapshot().vaults.first?.id)

        // Starting syncs drafts by itself, which would send this one too.
        try await NotesTestEnv.waitUntil { server.snapshot().requests.contains { $0.0 == "GET" && $0.1.hasPrefix("/api/drafts") } }
        try await Task.sleep(for: .seconds(2))
        Drafts.shared.set("journal", key, Drafts.doc("Half a thought"))
        try await NotesTestEnv.waitUntil(timeoutSeconds: 5) { server.snapshot().drafts["journal:\(key)"] != nil }

        await NotesTestEnv.tearDown(model: model, server: server)
    }
}
