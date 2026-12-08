import Testing
@testable import NotesKit

struct TodoLinesTests {
    @Test func typedMarksBecomeBoxes() {
        #expect(TodoLines.typed(from: "[]", to: "[] ") == "☐ ")
        #expect(TodoLines.typed(from: "a\n[x]b", to: "a\n[x] b") == "a\n☑ b")
        #expect(TodoLines.typed(from: "TODO", to: "TODO ") == "☐ ")
        #expect(TodoLines.typed(from: "see []", to: "see [] ") == nil)
        // Pasted, not typed.
        #expect(TodoLines.typed(from: "", to: "[] milk") == nil)
        // Letters put in by an input method, or the text sent.
        #expect(TodoLines.typed(from: "☐ milk", to: "") == nil)
    }

    @Test func returnGoesOnAndEnds() {
        #expect(TodoLines.typed(from: "☐ milk", to: "☐ milk\n") == "☐ milk\n☐ ")
        #expect(TodoLines.typed(from: "☐ milkeggs", to: "☐ milk\neggs") == "☐ milk\n☐ eggs")
        #expect(TodoLines.typed(from: "☐ milk\n☐ ", to: "☐ milk\n☐ \n") == "☐ milk\n")
        #expect(TodoLines.typed(from: "milk", to: "milk\n") == nil)
    }

    @Test func backspaceTakesTheBox() {
        #expect(TodoLines.typed(from: "☐ ", to: "☐") == "")
        #expect(TodoLines.typed(from: "a\n☐ b", to: "a\n☐b") == "a\nb")
        #expect(TodoLines.typed(from: "☐ a b", to: "☐ ab") == nil)
    }

    @Test func togglesTheLine() {
        let text = "a\nb"
        #expect(TodoLines.toggled(text, at: text.endIndex) == "a\n☐ b")
        #expect(TodoLines.toggled("☐ a", at: "☐ a".endIndex) == "a")
        #expect(TodoLines.isTodo("a\n☐ b", at: "a\n☐ b".endIndex))
        #expect(!TodoLines.isTodo("☐ a\nb", at: "☐ a\nb".endIndex))
    }

    @Test func readsAsTodos() {
        #expect(TodoLines.isBlank("☐ \n☐ ") && TodoLines.isBlank(" ") && !TodoLines.isBlank("☐ a"))
        let entries = EntryParser.parseEntries(TodoLines.marks("note\n☐ milk #shop\n☑ eggs"), today: "2026-12-08")
        #expect(entries.map(\.kind) == [.note, .todo, .todo])
        #expect(entries.map(\.title) == ["", "milk", "eggs"])
    }

    @Test func draftsKeepTheirCheckboxes() {
        let doc = TodoLines.doc("note\n☐ milk\n☑ eggs")
        #expect(doc["content"]?.arrayValue?.compactMap { $0["type"]?.stringValue } == ["paragraph", "taskList"])
        #expect(Doc.previewLines(doc).joined(separator: "\n") == "note\n☐ milk\n☑ eggs")
        #expect(EntryParser.entries(from: doc, today: "2026-12-08").map(\.kind) == [.note, .todo, .todo])
    }
}
