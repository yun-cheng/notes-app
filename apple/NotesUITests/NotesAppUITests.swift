import NotesKit
import XCTest

@MainActor
final class NotesAppUITests: XCTestCase {
    private var server: UITestLoopbackServer!
    private var activeApp: XCUIApplication?

    override func setUp() async throws {
        continueAfterFailure = false
        server = try UITestLoopbackServer()
    }

    override func tearDown() async throws {
        // Terminate the AUT before closing the loopback socket so XCTest teardown never stalls waiting on in-flight requests.
        activeApp?.terminate()
        activeApp = nil
        server?.close()
        server = nil
    }

    private func launchApp() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-server", server.baseURL]
        app.launch()
        activeApp = app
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

    // MARK: - Helpers

    private func signInDemo(_ app: XCUIApplication) {
        let demoButton = app.buttons["Use the demo account"]
        XCTAssertTrue(demoButton.waitForExistence(timeout: 15), "Expected Use the demo account CTA")
        demoButton.tap()
        XCTAssertTrue(app.staticTexts["Quick notes"].firstMatch.waitForExistence(timeout: 15))
    }

    private func openSpace(_ name: String, in app: XCUIApplication) {
        let row = app.staticTexts[name].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 15), "Expected space row \(name)")
        row.tap()
    }

    private func popNavigationBar(in app: XCUIApplication) {
        let spacesBack = app.navigationBars.buttons["Spaces"]
        let genericBack = app.navigationBars.buttons["Back"]
        if spacesBack.waitForExistence(timeout: 2) {
            spacesBack.tap()
        } else if genericBack.exists {
            genericBack.tap()
        } else {
            let firstNavBtn = app.navigationBars.buttons.element(boundBy: 0)
            XCTAssertTrue(firstNavBtn.waitForExistence(timeout: 5))
            firstNavBtn.tap()
        }
    }

    private func goBackToSpaces(in app: XCUIApplication) {
        popNavigationBar(in: app)
        if !app.staticTexts["Quick notes"].firstMatch.waitForExistence(timeout: 3) {
            let spacesTab = app.buttons["Spaces"].firstMatch
            if spacesTab.exists { spacesTab.tap() }
        }
        XCTAssertTrue(app.staticTexts["Quick notes"].firstMatch.waitForExistence(timeout: 10))
    }

    private func seedCard(id: String, vaultId: String, payload: String, updatedAt: Int64) {
        server.withState { s in
            s.seq += 1
            s.records[id] = CardRecord(
                id: id,
                vault_id: vaultId,
                updated_at: updatedAt,
                deleted: false,
                seq: s.seq,
                payload: payload
            )
        }
    }

    private func waitForServerRecord(timeout: TimeInterval = 10, matching predicate: (CardRecord) -> Bool) async throws -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if server.snapshot().records.values.contains(where: predicate) {
                return true
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        return false
    }

    private func tapMenuChoice(_ label: String, in app: XCUIApplication) {
        let button = app.buttons[label].firstMatch
        if button.waitForExistence(timeout: 3) {
            button.tap()
            return
        }
        let prefixed = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label)).firstMatch
        if prefixed.waitForExistence(timeout: 2) {
            prefixed.tap()
            return
        }
        let text = app.staticTexts[label].firstMatch
        XCTAssertTrue(text.waitForExistence(timeout: 5), "Expected menu choice \(label)")
        text.tap()
    }

    // MARK: - Expanded E2E Flows

    func testMultiSpaceSwitchingAndPinLockRelockPrivacyBoundary() async throws {
        let acctId = server.snapshot().accountId
        let personalVaultId = "vault-\(acctId)"
        let quickVaultId = Vault.quickNotesId(of: acctId)
        let lockedVaultId = "v-ui-diary-\(acctId)"
        let pinHash = VaultPin.hash("1234")
        server.withState { s in
            s.vaultsJSON.append(UITestLoopbackServer.vaultJSON(
                id: lockedVaultId,
                name: "Diary",
                ownerId: acctId,
                lock: "pin",
                pin: pinHash,
                createdAt: 2_000
            ))
        }
        seedCard(
            id: "ui-personal-1",
            vaultId: personalVaultId,
            payload: #"{"type":"note","title":"Personal space entry","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Only in Personal"}]}]},"tags":[],"createdAt":2100}"#,
            updatedAt: 2_100
        )
        seedCard(
            id: "ui-quick-1",
            vaultId: quickVaultId,
            payload: #"{"type":"note","title":"Quick scratch entry","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Only in Quick notes"}]}]},"tags":[],"createdAt":2200}"#,
            updatedAt: 2_200
        )
        seedCard(
            id: "ui-diary-secret",
            vaultId: lockedVaultId,
            payload: #"{"type":"note","title":"Diary PIN secret","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Locked private text"}]}]},"tags":[],"createdAt":2300}"#,
            updatedAt: 2_300
        )

        let app = launchApp()
        signInDemo(app)

        // 1. Switch across unlocked spaces and verify entries stay scoped to their space.
        openSpace("Personal", in: app)
        XCTAssertTrue(app.staticTexts["Personal space entry"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Diary PIN secret"].exists)
        goBackToSpaces(in: app)

        openSpace("Quick notes", in: app)
        XCTAssertTrue(app.staticTexts["Quick scratch entry"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Personal space entry"].exists)
        goBackToSpaces(in: app)

        // 2. Global search must not leak entries from PIN-locked Diary.
        let searchButton = app.buttons["Search"].firstMatch
        XCTAssertTrue(searchButton.waitForExistence(timeout: 8))
        searchButton.tap()
        let globalField = app.textFields["Search notes, todos and tags"].firstMatch
        XCTAssertTrue(globalField.waitForExistence(timeout: 8))
        globalField.tap()
        globalField.typeText("Diary PIN secret")
        let noResults = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "No results for")).firstMatch
        XCTAssertTrue(noResults.waitForExistence(timeout: 10), "Expected locked secret search to finish with no results")
        XCTAssertFalse(app.staticTexts["Diary PIN secret"].exists)
        let closeSearch = app.buttons["Close search"].firstMatch
        if closeSearch.exists { closeSearch.tap() }

        // 3. Open Diary, reject wrong PIN, unlock with 1234, then explicitly re-lock.
        openSpace("Diary", in: app)
        let pinField = app.secureTextFields["PIN"]
        XCTAssertTrue(pinField.waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Diary PIN secret"].exists)

        pinField.tap()
        pinField.typeText("0000\n")
        XCTAssertTrue(app.staticTexts["That PIN isn't right."].waitForExistence(timeout: 10))

        pinField.tap()
        pinField.typeText("1234\n")
        XCTAssertTrue(app.staticTexts["Diary PIN secret"].firstMatch.waitForExistence(timeout: 15))

        let lockButton = app.buttons["Lock space"].firstMatch
        XCTAssertTrue(lockButton.waitForExistence(timeout: 8))
        lockButton.tap()
        XCTAssertTrue(app.secureTextFields["PIN"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Diary PIN secret"].exists)
    }

    func testTodoCompletionAndBoardViewSwitch() async throws {
        let acctId = server.snapshot().accountId
        let personalVaultId = "vault-\(acctId)"
        seedCard(
            id: "ui-todo-board-1",
            vaultId: personalVaultId,
            payload: #"{"type":"todo","title":"Ship wave 5 UI test","status":"open","due":null,"completedAt":null,"content":{"type":"doc","content":[]},"tags":[],"createdAt":3100}"#,
            updatedAt: 3_100
        )
        seedCard(
            id: "ui-note-board-1",
            vaultId: personalVaultId,
            payload: #"{"type":"note","title":"Companion note","content":{"type":"doc","content":[]},"tags":[],"createdAt":3200}"#,
            updatedAt: 3_200
        )

        let app = launchApp()
        signInDemo(app)
        openSpace("Personal", in: app)

        // Open the todo in EntrySheet where TodoCheck is exposed as an independent button (BubbleView combines children).
        let todoRow = app.staticTexts["Ship wave 5 UI test"].firstMatch
        XCTAssertTrue(todoRow.waitForExistence(timeout: 10))
        todoRow.tap()

        let notDone = app.buttons["Not done"].firstMatch
        XCTAssertTrue(notDone.waitForExistence(timeout: 8))
        notDone.tap()

        let syncedDone = try await waitForServerRecord {
            $0.id == "ui-todo-board-1" && $0.payload.contains("\"status\":\"done\"")
        }
        XCTAssertTrue(syncedDone, "Expected completed todo status to sync to server")

        // Close EntrySheet via the top-most Done button in EntrySheetHeader (distinct from TodoCheck's Done label).
        let doneButtons = app.buttons.matching(identifier: "Done").allElementsBoundByIndex
        if let headerDone = doneButtons.min(by: { $0.frame.minY < $1.frame.minY }) {
            headerDone.tap()
        } else {
            app.buttons["Done"].firstMatch.tap()
        }

        // Switch from List layout to Board layout and verify status columns render.
        let showAsList = app.buttons["Show as: List"].firstMatch
        XCTAssertTrue(showAsList.waitForExistence(timeout: 8))
        showAsList.tap()
        tapMenuChoice("Board", in: app)

        XCTAssertTrue(app.buttons["Show as: Board"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Open"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Done"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Ship wave 5 UI test"].firstMatch.waitForExistence(timeout: 10))

        // Switch back to List layout.
        app.buttons["Show as: Board"].firstMatch.tap()
        tapMenuChoice("List", in: app)
        XCTAssertTrue(app.buttons["Show as: List"].firstMatch.waitForExistence(timeout: 10))
    }

    func testInSpaceSearchAndTypeFilter() async throws {
        let acctId = server.snapshot().accountId
        let personalVaultId = "vault-\(acctId)"
        seedCard(
            id: "ui-sf-1",
            vaultId: personalVaultId,
            payload: #"{"type":"note","title":"Alpha architecture doc","content":{"type":"doc","content":[]},"tags":[],"createdAt":4100}"#,
            updatedAt: 4_100
        )
        seedCard(
            id: "ui-sf-2",
            vaultId: personalVaultId,
            payload: #"{"type":"todo","title":"Beta release checklist","status":"open","due":null,"completedAt":null,"content":{"type":"doc","content":[]},"tags":[],"createdAt":4200}"#,
            updatedAt: 4_200
        )
        seedCard(
            id: "ui-sf-3",
            vaultId: personalVaultId,
            payload: #"{"type":"note","title":"Gamma coffee beans","content":{"type":"doc","content":[]},"tags":[],"createdAt":4300}"#,
            updatedAt: 4_300
        )

        let app = launchApp()
        signInDemo(app)
        openSpace("Personal", in: app)

        XCTAssertTrue(app.staticTexts["Alpha architecture doc"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Beta release checklist"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Gamma coffee beans"].firstMatch.waitForExistence(timeout: 10))

        // 1. Filter by Type -> Todos, then clear back to Any type via the leading chip (always visible on iPhone).
        tapMenuChoice("Type", in: app)
        tapMenuChoice("Todos", in: app)

        XCTAssertTrue(app.staticTexts["Beta release checklist"].firstMatch.waitForExistence(timeout: 8))
        XCTAssertFalse(app.staticTexts["Alpha architecture doc"].exists)
        XCTAssertFalse(app.staticTexts["Gamma coffee beans"].exists)

        tapMenuChoice("Todos", in: app)
        tapMenuChoice("Any type", in: app)
        XCTAssertTrue(app.staticTexts["Alpha architecture doc"].firstMatch.waitForExistence(timeout: 8))

        // 2. In-space live search.
        let searchBtn = app.buttons["Search"].firstMatch
        XCTAssertTrue(searchBtn.waitForExistence(timeout: 8))
        searchBtn.tap()
        let searchField = app.textFields["Search Personal"].firstMatch
        XCTAssertTrue(searchField.waitForExistence(timeout: 8))
        searchField.tap()
        searchField.typeText("Gamma")

        XCTAssertTrue(app.staticTexts["Gamma coffee beans"].firstMatch.waitForExistence(timeout: 8))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertFalse(app.staticTexts["Alpha architecture doc"].exists)
        XCTAssertFalse(app.staticTexts["Beta release checklist"].exists)

        let closeSearch = app.buttons["Close search"].firstMatch
        XCTAssertTrue(closeSearch.waitForExistence(timeout: 8))
        closeSearch.tap()
        XCTAssertTrue(app.staticTexts["Alpha architecture doc"].firstMatch.waitForExistence(timeout: 8))
    }

    func testEntryEditToastUndoAndTrashRestore() async throws {
        let acctId = server.snapshot().accountId
        let personalVaultId = "vault-\(acctId)"
        seedCard(
            id: "ui-edit-1",
            vaultId: personalVaultId,
            payload: #"{"type":"note","title":"Draft roadmap","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Initial draft text"}]}]},"tags":[],"createdAt":5100}"#,
            updatedAt: 5_100
        )

        let app = launchApp()
        signInDemo(app)
        openSpace("Personal", in: app)

        let entryRow = app.staticTexts["Draft roadmap"].firstMatch
        XCTAssertTrue(entryRow.waitForExistence(timeout: 10))
        entryRow.tap()

        // 1. Edit title in EntrySheet and save with Done.
        // Non-empty SwiftUI TextField("Title", axis: .vertical) exposes its text as `value` and "Title" as `placeholderValue`.
        XCTAssertTrue(app.buttons["Done"].firstMatch.waitForExistence(timeout: 10), "Expected EntrySheet to open")
        let titlePred = NSPredicate(format: "value == %@ OR placeholderValue == %@ OR label == %@", "Draft roadmap", "Title", "Title")
        let titleView = app.textViews.matching(titlePred).firstMatch
        let titleField = app.textFields.matching(titlePred).firstMatch
        let editor: XCUIElement
        if titleView.waitForExistence(timeout: 6) {
            editor = titleView
        } else {
            XCTAssertTrue(titleField.waitForExistence(timeout: 6), "Expected EntrySheet title editor")
            editor = titleField
        }
        // Tap near the trailing edge of the title field so the caret lands after "Draft roadmap" cleanly.
        editor.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        editor.typeText(" v2")
        let doneBtn = app.buttons["Done"].firstMatch
        XCTAssertTrue(doneBtn.waitForExistence(timeout: 6))
        doneBtn.tap()

        XCTAssertTrue(app.staticTexts["Draft roadmap v2"].firstMatch.waitForExistence(timeout: 10))
        let editedSynced = try await waitForServerRecord {
            $0.id == "ui-edit-1" && $0.payload.contains("Draft roadmap v2")
        }
        XCTAssertTrue(editedSynced, "Expected edited title to sync to server")

        // 2. Move to Trash via EntrySheet overflow menu and Undo via toast.
        app.staticTexts["Draft roadmap v2"].firstMatch.tap()
        let moreOptions = app.buttons["More options"].firstMatch
        XCTAssertTrue(moreOptions.waitForExistence(timeout: 8))
        moreOptions.tap()
        tapMenuChoice("Move to Trash", in: app)

        let undoBtn = app.buttons["Undo"].firstMatch
        XCTAssertTrue(undoBtn.waitForExistence(timeout: 6))
        undoBtn.tap()
        XCTAssertTrue(app.staticTexts["Draft roadmap v2"].firstMatch.waitForExistence(timeout: 10))

        // 3. Move to Trash again and restore from More -> Trash.
        app.staticTexts["Draft roadmap v2"].firstMatch.tap()
        XCTAssertTrue(app.buttons["More options"].firstMatch.waitForExistence(timeout: 8))
        app.buttons["More options"].firstMatch.tap()
        tapMenuChoice("Move to Trash", in: app)
        let deletedSynced = try await waitForServerRecord { $0.id == "ui-edit-1" && $0.deleted }
        XCTAssertTrue(deletedSynced, "Expected trashed state to sync to server")

        goBackToSpaces(in: app)
        let moreTab = app.buttons["More"].firstMatch
        XCTAssertTrue(moreTab.waitForExistence(timeout: 8))
        moreTab.tap()
        let trashRow = app.staticTexts["Trash"].firstMatch
        XCTAssertTrue(trashRow.waitForExistence(timeout: 8))
        trashRow.tap()

        let trashedEntry = app.staticTexts["Draft roadmap v2"].firstMatch
        XCTAssertTrue(trashedEntry.waitForExistence(timeout: 10))
        trashedEntry.tap()
        let restoreBtn = app.buttons["Restore"].firstMatch
        XCTAssertTrue(restoreBtn.waitForExistence(timeout: 8))
        restoreBtn.tap()

        let restoredSynced = try await waitForServerRecord { $0.id == "ui-edit-1" && !$0.deleted }
        XCTAssertTrue(restoredSynced, "Expected restored state to sync to server")

        goBackToSpaces(in: app)
        let spacesTab = app.buttons["Spaces"].firstMatch
        if spacesTab.exists { spacesTab.tap() }
        openSpace("Personal", in: app)
        XCTAssertTrue(app.staticTexts["Draft roadmap v2"].firstMatch.waitForExistence(timeout: 10))
    }
}
