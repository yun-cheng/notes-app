import NotesKit
import XCTest

@MainActor
final class NotesAppUITests: XCTestCase {
    private struct TestAbortError: Error {}

    private var server: UITestLoopbackServer!
    private var activeApp: XCUIApplication?

    override func setUp() async throws {
        // Never use continueAfterFailure = false in async Swift tests: XCTest's Obj-C interruption exception
        // leaks Swift concurrency continuations and deadlocks tearDown(). Use `try require(...)` to abort cleanly.
        continueAfterFailure = true
        server = try UITestLoopbackServer()
    }

    override func tearDown() async throws {
        // Terminate the AUT before closing the loopback socket so XCTest teardown never stalls waiting on in-flight requests.
        activeApp?.terminate()
        activeApp = nil
        server?.close()
        server = nil
    }

    private func require(
        _ condition: @autoclosure () -> Bool,
        _ message: @autoclosure () -> String = "Assertion failed",
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        if !condition() {
            XCTFail(message(), file: file, line: line)
            throw TestAbortError()
        }
    }

    private func debugSummary(_ app: XCUIApplication) -> String {
        let buttons = app.buttons.allElementsBoundByIndex.prefix(20).map { $0.label }.filter { !$0.isEmpty }
        let texts = app.staticTexts.allElementsBoundByIndex.prefix(20).map { $0.label }.filter { !$0.isEmpty }
        let fields = app.textFields.allElementsBoundByIndex.prefix(5).map { "\($0.label)=\(String(describing: $0.value ?? ""))" }
        return "buttons=\(buttons) texts=\(texts) fields=\(fields)"
    }

    private func typeIntoSearchField(_ field: XCUIElement, text: String) {
        field.tap()
        field.typeText(text)
        // PhoneFrame swaps Sidebar -> SearchResults on the first non-empty character; if UIKit drops focus mid-typing,
        // tap the trailing edge of the now-stable search field and finish typing the remaining characters.
        if field.exists, let current = field.value as? String, current != text, current != field.placeholderValue, text.hasPrefix(current) {
            let remaining = String(text.dropFirst(current.count))
            if !remaining.isEmpty {
                field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
                field.typeText(remaining)
            }
        }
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

    private func signInDemo(_ app: XCUIApplication) throws {
        let demoButton = app.buttons["Use the demo account"]
        try require(demoButton.waitForExistence(timeout: 15), "Expected Use the demo account CTA")
        demoButton.tap()
        try require(app.staticTexts["Quick notes"].firstMatch.waitForExistence(timeout: 15), "Expected Spaces list after demo sign-in")
    }

    private func openSpace(_ name: String, in app: XCUIApplication) throws {
        let row = app.staticTexts[name].firstMatch
        try require(row.waitForExistence(timeout: 15), "Expected space row \(name)")
        row.tap()
    }

    private func popNavigationBar(in app: XCUIApplication) throws {
        let spacesBack = app.navigationBars.buttons["Spaces"]
        let genericBack = app.navigationBars.buttons["Back"]
        if spacesBack.waitForExistence(timeout: 2) {
            spacesBack.tap()
        } else if genericBack.exists {
            genericBack.tap()
        } else {
            let firstNavBtn = app.navigationBars.buttons.element(boundBy: 0)
            try require(firstNavBtn.waitForExistence(timeout: 5), "Expected navigation bar back button")
            firstNavBtn.tap()
        }
    }

    private func goBackToSpaces(in app: XCUIApplication) throws {
        try popNavigationBar(in: app)
        if !app.staticTexts["Quick notes"].firstMatch.waitForExistence(timeout: 3) {
            let spacesTab = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Spaces")).firstMatch
            if spacesTab.exists { spacesTab.tap() }
        }
        try require(app.staticTexts["Quick notes"].firstMatch.waitForExistence(timeout: 10), "Expected Spaces list")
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
            guard let server else { return false }
            if server.snapshot().records.values.contains(where: predicate) {
                return true
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        return false
    }

    private func tapMenuChoice(_ label: String, in app: XCUIApplication, timeout: TimeInterval = 8) async throws {
        let exactBtn = app.buttons[label].firstMatch
        if exactBtn.waitForExistence(timeout: min(timeout, 3)) {
            exactBtn.tap()
            return
        }
        let containsBtn = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
        if containsBtn.waitForExistence(timeout: 2) {
            containsBtn.tap()
            return
        }
        let text = app.staticTexts[label].firstMatch
        if text.waitForExistence(timeout: 2) {
            text.tap()
            return
        }
        try require(false, "Expected menu choice \(label) | \(debugSummary(app))")
    }

    private func trashOpenEntryViaMoreMenu(in app: XCUIApplication) async throws {
        let moreOptions = app.buttons["More options"].firstMatch
        try require(moreOptions.waitForExistence(timeout: 8), "Expected More options button in EntrySheet | \(debugSummary(app))")
        // On compact iPhone, EntrySheet starts at a short bottom detent so a 14-item UIMenu opens upwards and can push
        // "Move to Trash" off the top edge. Expand the sheet to .large first when its header sits in the lower half.
        let screenHeight = app.frame.height
        if screenHeight > 0 && moreOptions.frame.midY > screenHeight * 0.45 {
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: max(0.2, min(0.9, moreOptions.frame.midY / screenHeight))))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12))
            start.press(forDuration: 0.05, thenDragTo: end)
        }
        moreOptions.tap()
        let trashBtn = app.buttons["Move to Trash"].firstMatch
        if trashBtn.waitForExistence(timeout: 4) {
            trashBtn.tap()
            return
        }
        // Retry once if the first tap landed while the sheet detent was finishing its settle animation.
        if moreOptions.exists {
            moreOptions.tap()
        }
        try await tapMenuChoice("Move to Trash", in: app)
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
        try signInDemo(app)

        // 1. Switch across unlocked spaces and verify entries stay scoped to their space.
        try openSpace("Personal", in: app)
        try require(app.staticTexts["Personal space entry"].firstMatch.waitForExistence(timeout: 10), "Expected Personal entry")
        XCTAssertFalse(app.staticTexts["Diary PIN secret"].exists)
        try goBackToSpaces(in: app)

        try openSpace("Quick notes", in: app)
        try require(app.staticTexts["Quick scratch entry"].firstMatch.waitForExistence(timeout: 10), "Expected Quick notes entry")
        XCTAssertFalse(app.staticTexts["Personal space entry"].exists)
        try goBackToSpaces(in: app)

        // 2. Global search must index unlocked entries while never leaking entries from PIN-locked Diary.
        let searchButton = app.buttons["Search"].firstMatch
        try require(searchButton.waitForExistence(timeout: 8), "Expected global Search button | \(debugSummary(app))")
        searchButton.tap()
        let globalField = app.textFields["Search notes, todos and tags"].firstMatch
        try require(globalField.waitForExistence(timeout: 8), "Expected global search field | \(debugSummary(app))")
        typeIntoSearchField(globalField, text: "Personal space entry")
        try require(
            app.staticTexts["Personal space entry"].firstMatch.waitForExistence(timeout: 10),
            "Expected global search to find unlocked Personal entry | \(debugSummary(app))"
        )
        let closeSearch1 = app.buttons["Close search"].firstMatch
        try require(closeSearch1.waitForExistence(timeout: 8), "Expected Close search button | \(debugSummary(app))")
        closeSearch1.tap()

        try require(searchButton.waitForExistence(timeout: 8), "Expected Search button after closing search")
        searchButton.tap()
        try require(globalField.waitForExistence(timeout: 8), "Expected global search field on reopen")
        // Search a phrase unique to the locked Diary note body (does not match the space name "Diary").
        typeIntoSearchField(globalField, text: "Locked private text")
        let noResults = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "No results for")).firstMatch
        try require(
            noResults.waitForExistence(timeout: 10),
            "Expected locked secret search to finish with no results | \(debugSummary(app))"
        )
        XCTAssertFalse(app.staticTexts["Diary PIN secret"].exists)
        XCTAssertFalse(app.staticTexts["Locked private text"].exists)
        let closeSearch2 = app.buttons["Close search"].firstMatch
        if closeSearch2.exists { closeSearch2.tap() }

        // 3. Open Diary, reject wrong PIN, unlock with 1234, then explicitly re-lock.
        try openSpace("Diary", in: app)
        let pinField = app.secureTextFields["PIN"]
        try require(pinField.waitForExistence(timeout: 10), "Expected PIN prompt for Diary")
        XCTAssertFalse(app.staticTexts["Diary PIN secret"].exists)

        pinField.tap()
        pinField.typeText("0000\n")
        try require(app.staticTexts["That PIN isn't right."].waitForExistence(timeout: 10), "Expected wrong PIN error")

        pinField.tap()
        pinField.typeText("1234\n")
        try require(app.staticTexts["Diary PIN secret"].firstMatch.waitForExistence(timeout: 15), "Expected Diary secret after unlock")

        let lockButton = app.buttons["Lock space"].firstMatch
        try require(lockButton.waitForExistence(timeout: 8), "Expected Lock space button")
        lockButton.tap()
        try require(app.secureTextFields["PIN"].waitForExistence(timeout: 10), "Expected PIN prompt after re-lock")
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
        try signInDemo(app)
        try openSpace("Personal", in: app)

        // Open the todo in EntrySheet where TodoCheck is exposed as an independent button (BubbleView combines children).
        let todoRow = app.staticTexts["Ship wave 5 UI test"].firstMatch
        try require(todoRow.waitForExistence(timeout: 10), "Expected seeded todo")
        todoRow.tap()

        // Pick the hittable Not done checkbox inside the presented EntrySheet (not an obscured background bubble button).
        let notDoneDeadline = Date().addingTimeInterval(10)
        var hittableNotDone: XCUIElement?
        while Date() < notDoneDeadline {
            if let hit = app.buttons.matching(NSPredicate(format: "label == %@", "Not done"))
                .allElementsBoundByIndex
                .first(where: { $0.exists && $0.isHittable }) {
                hittableNotDone = hit
                break
            }
            try await Task.sleep(for: .milliseconds(150))
        }
        try require(hittableNotDone != nil, "Expected hittable Not done checkbox in EntrySheet (\(debugSummary(app)))")
        hittableNotDone?.tap()

        let syncedDone = try await waitForServerRecord {
            $0.id == "ui-todo-board-1" && $0.payload.contains("\"status\":\"done\"")
        }
        try require(syncedDone, "Expected completed todo status to sync to server")

        // Close EntrySheet via the top-most Done button in EntrySheetHeader (distinct from TodoCheck's Done label).
        let doneButtons = app.buttons.matching(identifier: "Done").allElementsBoundByIndex
        if let headerDone = doneButtons.min(by: { $0.frame.minY < $1.frame.minY }) {
            headerDone.tap()
        } else {
            app.buttons["Done"].firstMatch.tap()
        }

        // Switch from List layout to Board layout and verify status columns render.
        let showAsList = app.buttons["Show as: List"].firstMatch
        try require(showAsList.waitForExistence(timeout: 8), "Expected Show as: List button")
        showAsList.tap()
        try await tapMenuChoice("Board", in: app)

        try require(app.buttons["Show as: Board"].firstMatch.waitForExistence(timeout: 10), "Expected Show as: Board button")
        try require(app.staticTexts["Open"].firstMatch.waitForExistence(timeout: 10), "Expected Open board column")
        // On compact iPhone (390pt), the 3rd column (Done) starts off-screen horizontally; scroll it into view if needed.
        let doneCard = app.staticTexts["Ship wave 5 UI test"].firstMatch
        if !doneCard.waitForExistence(timeout: 3) {
            app.swipeLeft()
            if !doneCard.waitForExistence(timeout: 2) {
                app.swipeLeft()
            }
        }
        try require(app.staticTexts["Done"].firstMatch.waitForExistence(timeout: 10), "Expected Done board column")
        try require(doneCard.waitForExistence(timeout: 10), "Expected completed todo in Board Done column")

        // Switch back to List layout.
        app.buttons["Show as: Board"].firstMatch.tap()
        try await tapMenuChoice("List", in: app)
        try require(app.buttons["Show as: List"].firstMatch.waitForExistence(timeout: 10), "Expected return to List layout")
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
        try signInDemo(app)
        try openSpace("Personal", in: app)

        try require(app.staticTexts["Alpha architecture doc"].firstMatch.waitForExistence(timeout: 10), "Expected Alpha note")
        try require(app.staticTexts["Beta release checklist"].firstMatch.waitForExistence(timeout: 10), "Expected Beta todo")
        try require(app.staticTexts["Gamma coffee beans"].firstMatch.waitForExistence(timeout: 10), "Expected Gamma note")

        // 1. Filter by Type -> Todos, then clear back to Any type via the leading chip (always visible on iPhone).
        try await tapMenuChoice("Type", in: app)
        try await tapMenuChoice("Todos", in: app)

        try require(app.staticTexts["Beta release checklist"].firstMatch.waitForExistence(timeout: 8), "Expected Beta todo under Todos filter")
        XCTAssertFalse(app.staticTexts["Alpha architecture doc"].exists)
        XCTAssertFalse(app.staticTexts["Gamma coffee beans"].exists)

        try await tapMenuChoice("Todos", in: app)
        try await tapMenuChoice("Any type", in: app)
        try require(app.staticTexts["Alpha architecture doc"].firstMatch.waitForExistence(timeout: 8), "Expected Alpha note after clearing filter")

        // 2. In-space live search.
        let searchBtn = app.buttons["Search"].firstMatch
        try require(searchBtn.waitForExistence(timeout: 8), "Expected in-space Search button")
        searchBtn.tap()
        let searchField = app.textFields["Search Personal"].firstMatch
        try require(searchField.waitForExistence(timeout: 8), "Expected Search Personal field")
        searchField.tap()
        searchField.typeText("Gamma")

        try require(app.staticTexts["Gamma coffee beans"].firstMatch.waitForExistence(timeout: 8), "Expected Gamma search result")
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertFalse(app.staticTexts["Alpha architecture doc"].exists)
        XCTAssertFalse(app.staticTexts["Beta release checklist"].exists)

        let closeSearch = app.buttons["Close search"].firstMatch
        try require(closeSearch.waitForExistence(timeout: 8), "Expected Close search button")
        closeSearch.tap()
        try require(app.staticTexts["Alpha architecture doc"].firstMatch.waitForExistence(timeout: 8), "Expected full list after closing search")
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

        var app = launchApp()
        try signInDemo(app)
        try openSpace("Personal", in: app)

        let entryRow = app.staticTexts["Draft roadmap"].firstMatch
        try require(entryRow.waitForExistence(timeout: 10), "Expected seeded Draft roadmap entry")
        entryRow.tap()

        // 1. Edit title in EntrySheet and save with Done.
        // Non-empty SwiftUI TextField("Title", axis: .vertical) exposes its text as `value` and "Title" as `placeholderValue`.
        try require(app.buttons["Done"].firstMatch.waitForExistence(timeout: 10), "Expected EntrySheet to open")
        let titlePred = NSPredicate(format: "value == %@ OR placeholderValue == %@ OR label == %@", "Draft roadmap", "Title", "Title")
        let titleField = app.textFields.matching(titlePred).firstMatch
        let titleView = app.textViews.matching(titlePred).firstMatch
        let editor: XCUIElement
        if titleField.waitForExistence(timeout: 6) {
            editor = titleField
        } else {
            try require(titleView.waitForExistence(timeout: 6), "Expected EntrySheet title editor")
            editor = titleView
        }
        // Tap near the trailing edge of the title field so the caret lands after "Draft roadmap" cleanly.
        editor.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        editor.typeText(" v2")
        let doneBtn = app.buttons["Done"].firstMatch
        try require(doneBtn.waitForExistence(timeout: 6), "Expected Done button in EntrySheet")
        doneBtn.tap()

        try require(app.staticTexts["Draft roadmap v2"].firstMatch.waitForExistence(timeout: 10), "Expected edited title in stream")
        let editedSynced = try await waitForServerRecord {
            $0.id == "ui-edit-1" && $0.payload.contains("Draft roadmap v2")
        }
        try require(editedSynced, "Expected edited title to sync to server")

        // Relaunch against the same loopback server to both assert persistence and start Step 2 with a clean
        // UIKit animation quiescence state (dismissing a .sheet with an open keyboard can stall XCUITest idle on iOS 27).
        app.terminate()
        app = launchApp()
        try openSpace("Personal", in: app)
        try require(app.staticTexts["Draft roadmap v2"].firstMatch.waitForExistence(timeout: 10), "Expected edited title to persist after relaunch")

        // 2. Move to Trash via EntrySheet overflow menu and Undo via toast.
        app.staticTexts["Draft roadmap v2"].firstMatch.tap()
        try await trashOpenEntryViaMoreMenu(in: app)

        let undoBtn = app.buttons["Undo"].firstMatch
        try require(undoBtn.waitForExistence(timeout: 6), "Expected Undo toast button after Move to Trash | \(debugSummary(app))")
        undoBtn.tap()
        try require(app.staticTexts["Draft roadmap v2"].firstMatch.waitForExistence(timeout: 10), "Expected entry restored by Undo toast")

        // 3. Move to Trash again and restore from More -> Trash.
        app.staticTexts["Draft roadmap v2"].firstMatch.tap()
        try await trashOpenEntryViaMoreMenu(in: app)
        let deletedSynced = try await waitForServerRecord { $0.id == "ui-edit-1" && $0.deleted }
        try require(deletedSynced, "Expected trashed state to sync to server")

        try goBackToSpaces(in: app)
        let moreTab = app.buttons["More"].firstMatch
        try require(moreTab.waitForExistence(timeout: 8), "Expected More tab")
        moreTab.tap()
        let trashBtn = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Trash")).firstMatch
        let trashText = app.staticTexts["Trash"].firstMatch
        if !trashBtn.waitForExistence(timeout: 3) && !trashText.exists {
            app.swipeUp()
        }
        if trashBtn.waitForExistence(timeout: 5) {
            trashBtn.tap()
        } else {
            try require(trashText.waitForExistence(timeout: 5), "Expected Trash row in More tab | \(debugSummary(app))")
            trashText.tap()
        }

        let trashedEntry = app.staticTexts["Draft roadmap v2"].firstMatch
        try require(trashedEntry.waitForExistence(timeout: 10), "Expected trashed entry in Trash page")
        trashedEntry.tap()
        let restoreBtn = app.buttons["Restore"].firstMatch
        try require(restoreBtn.waitForExistence(timeout: 8), "Expected Restore button in Trash selection bar")
        restoreBtn.tap()

        let restoredSynced = try await waitForServerRecord { $0.id == "ui-edit-1" && !$0.deleted }
        try require(restoredSynced, "Expected restored state to sync to server")

        try goBackToSpaces(in: app)
        try openSpace("Personal", in: app)
        try require(app.staticTexts["Draft roadmap v2"].firstMatch.waitForExistence(timeout: 10), "Expected restored entry back in Personal")
    }
}
