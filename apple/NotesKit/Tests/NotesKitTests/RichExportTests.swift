import Foundation
import Testing

@testable import NotesKit

@Suite struct RichExportTests {
    private func sampleCards() -> [Card] {
        [
            Card(
                id: "tag-1", vaultId: "v1", updatedAt: 1000, deleted: false, seq: 1,
                payload: ["type": "tag", "title": "Travel", "pinned": false, "tags": [], "content": Doc.empty, "createdAt": 1000]
            ),
            Card(
                id: "note-1", vaultId: "v1", updatedAt: 2000, deleted: false, seq: 2,
                payload: [
                    "type": "note", "title": "Kyoto Trip", "tags": ["tag-1"], "createdAt": 2000,
                    "content": [
                        "type": "doc",
                        "content": [
                            ["type": "paragraph", "content": [["type": "text", "text": "Fushimi Inari"]]],
                            ["type": "photo", "attrs": ["id": "photo-abc", "alt": "Torii"]],
                            ["type": "file", "attrs": ["id": "file-pdf", "name": "pass.pdf"]],
                        ],
                    ],
                ]
            ),
            Card(
                id: "todo-1", vaultId: "v1", updatedAt: 3000, deleted: false, seq: 3,
                payload: [
                    "type": "todo", "title": "Book train", "status": "open",
                    "due": "2026-10-15", "dueTime": "09:00", "tags": ["tag-1"],
                    "content": Doc.fromText("Window seat"), "createdAt": 3000,
                ]
            ),
            Card(
                id: "todo-done", vaultId: "v1", updatedAt: 3000, deleted: false, seq: 4,
                payload: [
                    "type": "todo", "title": "Done item", "status": "done",
                    "due": "2026-10-14", "tags": [],
                    "content": Doc.empty, "createdAt": 3000,
                ]
            ),
        ]
    }

    @Test func exportsMarkdownMediaZipIcsAndPrintableHtml() {
        let cards = sampleCards()
        let index = CardIndex(cards)
        let res = RichExport.markdownMediaZip(
            index: index,
            cards: cards,
            assets: [
                // Omit explicit mime to verify JPEG magic-byte sniffing produces .jpg instead of .bin
                "photo-abc": RichExport.AssetData(data: Data([0xFF, 0xD8, 0xFF, 0xE0])),
                "file-pdf": RichExport.AssetData(data: Data([0x25, 0x50, 0x44, 0x46]), mime: "application/pdf", name: "pass (1).pdf"),
            ]
        )
        #expect(res.cardCount == 4)
        #expect(res.assetCount == 2)
        let unzipped = MarkdownImport.filesFromZip(res.zipData)
        let kyoto = unzipped.first(where: { $0.name.hasSuffix("Kyoto Trip.md") })
        #expect(kyoto != nil)
        #expect(kyoto?.text.contains("![Torii](../assets/photo-abc.jpg)") == true)
        #expect(kyoto?.text.contains("[pass.pdf](../assets/pass%20%281%29.pdf)") == true)

        let ics = RichExport.todosToIcs(cards: cards, calendarName: "My Tasks", includeDone: true, now: 1_700_000_000_000)
        #expect(ics.contains("BEGIN:VCALENDAR"))
        #expect(ics.contains("SUMMARY:Book train"))
        #expect(ics.contains("DTSTART:20261015T090000"))
        #expect(ics.contains("DTEND:20261015T100000"))
        #expect(ics.contains("STATUS:CONFIRMED"))
        #expect(!ics.contains("STATUS:COMPLETED"))

        let html = RichExport.cardsToPrintableHtml(index: index, cards: cards, title: "Japan <2026>")
        #expect(html.contains("<title>Japan &lt;2026&gt;</title>"))
        #expect(html.contains("Kyoto Trip"))
        #expect(html.contains("#Travel"))
    }

    @Test func parsesCaptureDeepLinks() {
        let url = URL(string: "notesapp://capture?title=Read%20Later&url=https%3A%2F%2Fexample.com&text=Interesting&vault=Reading&todo=1")!
        let parsed = Aliases.parseDeepLink(url)
        #expect(parsed == .capture(title: "Read Later", text: "Interesting", url: "https://example.com", vault: "Reading", todo: true))
    }
}
