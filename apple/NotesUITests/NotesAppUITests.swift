import NotesKit
import XCTest

@MainActor
final class NotesAppUITests: XCTestCase {
    private var server: UITestLoopbackServer!

    override func setUp() async throws {
        continueAfterFailure = false
        server = try UITestLoopbackServer()
    }

    override func tearDown() async throws {
        server?.close()
        server = nil
    }

    private func launchApp() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-server", server.baseURL]
        app.launch()
        return app
    }

    func testDemoSignInComposeTodoSyncsAndPersistsAcrossRelaunch() async throws {
        let app = launchApp()

        let demoButton = app.buttons["Use the demo account"]
        XCTAssertTrue(demoButton.waitForExistence(timeout: 15), "Expected dev build on loopback server to offer Use the demo account")
        demoButton.tap()

        // Open Quick notes from the iPhone Spaces list.
        let quickNotes = app.staticTexts["Quick notes"].firstMatch
        XCTAssertTrue(quickNotes.waitForExistence(timeout: 15))
        quickNotes.tap()

        // Find the journal writing box (TextField with axis: .vertical exposes as textView or textField on iOS).
        let textView = app.textViews["Write in the journal"]
        let textField = app.textFields["Write in the journal"]
        let composer: XCUIElement
        if textView.waitForExistence(timeout: 8) {
            composer = textView
        } else {
            XCTAssertTrue(textField.waitForExistence(timeout: 5))
            composer = textField
        }
        composer.tap()
        composer.typeText("[] E2E smoke todo #smoke")

        let saveButton = app.buttons["Save"]
        XCTAssertTrue(saveButton.waitForExistence(timeout: 5))
        saveButton.tap()

        // Verify the saved todo renders in the stream.
        let todoText = app.staticTexts["E2E smoke todo"].firstMatch
        XCTAssertTrue(todoText.waitForExistence(timeout: 10))

        // Wait for the debounced sync push to reach the loopback server.
        let deadline = Date().addingTimeInterval(10)
        var synced = false
        while Date() < deadline {
            if server.snapshot().records.values.contains(where: { $0.payload.contains("E2E smoke todo") }) {
                synced = true
                break
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertTrue(synced, "Expected saved todo to push to loopback server")

        // Relaunch against the same loopback server and verify persistence from SQLite + Keychain.
        app.terminate()
        let relaunched = launchApp()
        let quickNotesAgain = relaunched.staticTexts["Quick notes"].firstMatch
        XCTAssertTrue(quickNotesAgain.waitForExistence(timeout: 15))
        quickNotesAgain.tap()
        XCTAssertTrue(relaunched.staticTexts["E2E smoke todo"].firstMatch.waitForExistence(timeout: 10))
    }

    func testLockedSpaceEnforcesPinBeforeShowingSecretNote() async throws {
        let acctId = server.snapshot().accountId
        let lockedVaultId = "v-ui-locked-\(acctId)"
        let pinHash = VaultPin.hash("1357")
        server.withState { s in
            s.vaultsJSON.append(UITestLoopbackServer.vaultJSON(
                id: lockedVaultId,
                name: "Field Safe",
                ownerId: acctId,
                lock: "pin",
                pin: pinHash,
                createdAt: 2_000
            ))
            s.seq += 1
            s.records["ui-secret-1"] = CardRecord(
                id: "ui-secret-1",
                vault_id: lockedVaultId,
                updated_at: 2_500,
                deleted: false,
                seq: s.seq,
                payload: #"{"type":"note","title":"","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Simulator secret note"}]}]},"tags":[],"createdAt":2500}"#
            )
        }

        let app = launchApp()
        let demoButton = app.buttons["Use the demo account"]
        XCTAssertTrue(demoButton.waitForExistence(timeout: 15))
        demoButton.tap()

        let safeRow = app.staticTexts["Field Safe"].firstMatch
        XCTAssertTrue(safeRow.waitForExistence(timeout: 15))
        safeRow.tap()

        // Locked view must appear and secret note must NOT be shown.
        let pinField = app.secureTextFields["PIN"]
        XCTAssertTrue(pinField.waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Simulator secret note"].exists)

        // Wrong PIN keeps the vault locked and displays the error bubble.
        pinField.tap()
        pinField.typeText("0000\n")
        XCTAssertTrue(app.staticTexts["That PIN isn't right."].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Simulator secret note"].exists)

        // Correct PIN unlocks and reveals the secret note.
        pinField.tap()
        pinField.typeText("1357\n")
        XCTAssertTrue(app.staticTexts["Simulator secret note"].firstMatch.waitForExistence(timeout: 15))
    }
}
