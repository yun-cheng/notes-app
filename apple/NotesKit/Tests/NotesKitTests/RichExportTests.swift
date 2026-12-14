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

    @Test func exportsMarkdownMediaZipAndSniffsMime() {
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
    }

    @Test func streamsMarkdownMediaZipWithEditedPhotosMimePreservationAndZipFileWriter() async throws {
        let card = Card(
            id: "note-edit", vaultId: "v1", updatedAt: 2000, deleted: false, seq: 5,
            payload: [
                "type": "note", "title": "Edited", "tags": [], "createdAt": 2000,
                "content": [
                    "type": "doc",
                    "content": [
                        ["type": "photo", "attrs": ["id": "p-orig", "edited": "p-edit", "alt": "Shot"]],
                        ["type": "photo", "attrs": ["id": "p-dup", "edited": "p-edit", "alt": "Copy"]],
                        ["type": "file", "attrs": ["id": "f-voice", "name": "voice", "mime": "audio/mp4"]],
                    ],
                ],
            ]
        )
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("rich-export-test-\(UUID().uuidString).zip")
        defer { try? FileManager.default.removeItem(at: tmp) }

        let stats = try await RichExport.writeMarkdownMediaZip(
            to: tmp,
            index: CardIndex([card]),
            cards: [card]
        ) { ref, _, _ in
            if ref.fetchId == "p-edit" {
                return RichExport.AssetData(data: Data([0xFF, 0xD8, 0xFF, 0xE0]))
            }
            if ref.fetchId == "f-voice" {
                return RichExport.AssetData(data: Data([1, 2, 3, 4]), mime: "application/octet-stream", name: ref.name)
            }
            return nil
        }
        #expect(stats.cardCount == 1)
        #expect(stats.assetCount == 2)

        let zipBytes = try Data(contentsOf: tmp)
        let unzipped = MarkdownImport.filesFromZip(zipBytes)
        let md = unzipped.first(where: { $0.name.hasSuffix("Edited.md") })?.text ?? ""
        #expect(md.contains("![Shot](../assets/p-orig.jpg)"))
        #expect(md.contains("![Copy](../assets/p-orig.jpg)"))
        #expect(md.contains("[voice](../assets/voice.m4a)"))

        // Writing after close throws ZipLimitError
        let writer = try RichExport.ZipFileWriter(url: tmp)
        await writer.close()
        await #expect(throws: RichExport.ZipLimitError.self) {
            try await writer.add(path: "after.txt", data: Data("nope".utf8))
        }
    }

    @Test func exportsIcsWithTimeValidationCrlfDefenseFoldingAndRedaction() {
        let cards = sampleCards()
        let ics = RichExport.todosToIcs(cards: cards, calendarName: "My Tasks, Q4;\r\nPlan", includeDone: true, now: 1_700_000_000_000)
        #expect(ics.contains("BEGIN:VCALENDAR"))
        #expect(ics.contains("X-WR-CALNAME:My Tasks\\, Q4\\;\\nPlan"))
        #expect(ics.contains("SUMMARY:Book train"))
        #expect(ics.contains("DTSTART:20261015T090000"))
        #expect(ics.contains("DTEND:20261015T100000"))
        #expect(ics.contains("STATUS:CONFIRMED"))
        #expect(!ics.contains("STATUS:COMPLETED"))

        let tricky = Card(
            id: "todo\r\ninject", vaultId: "v1", updatedAt: 3000, deleted: false, seq: 6,
            payload: [
                "type": "todo", "title": "", "status": "open",
                "due": "2026-10-18", "dueTime": "09:00\r\nSUMMARY:Injected", "tags": [],
                "content": [
                    "type": "doc",
                    "content": [[
                        "type": "paragraph",
                        "content": [
                            ["type": "text", "text": "Review "],
                            ["type": "cardLink", "attrs": ["id": "locked-id", "label": "Secret Title"]],
                        ],
                    ]],
                ],
                "createdAt": 3000,
            ]
        )
        let safeIcs = RichExport.todosToIcs(
            cards: [tricky],
            now: 1_700_000_000_000,
            titleOf: { id, fb in id == "locked-id" ? "Locked" : fb }
        )
        #expect(safeIcs.contains("UID:todo-inject@notes-app"))
        #expect(safeIcs.contains("DTSTART;VALUE=DATE:20261018"))
        #expect(!safeIcs.contains("SUMMARY:Injected"))
        #expect(safeIcs.contains("SUMMARY:Review Locked"))
        #expect(!safeIcs.contains("Secret Title"))

        let emojiTodo = Card(
            id: "todo-emoji", vaultId: "v1", updatedAt: 3000, deleted: false, seq: 7,
            payload: [
                "type": "todo", "title": .string(String(repeating: "🚀", count: 30)), "status": "open",
                "due": "2026-10-16", "tags": [], "content": Doc.empty, "createdAt": 3000,
            ]
        )
        let emojiIcs = RichExport.todosToIcs(cards: [emojiTodo], now: 1_700_000_000_000)
        for line in emojiIcs.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "\r\n") {
            #expect(line.utf8.count <= 75)
        }
    }

    @Test func exportsPrintableHtmlAndBackupZipRoundTrip() {
        let cards = sampleCards()
        let index = CardIndex(cards)
        let html = RichExport.cardsToPrintableHtml(index: index, cards: cards, title: "Japan <2026>")
        #expect(html.contains("<title>Japan &lt;2026&gt;</title>"))
        #expect(html.contains("Kyoto Trip"))
        #expect(html.contains("#Travel"))

        let utf8Card = Card(
            id: "note-utf8", vaultId: "v1", updatedAt: 4000, deleted: false, seq: 8,
            payload: ["type": "note", "title": "京都メモ", "tags": [], "content": Doc.fromText("抹茶ラテ"), "createdAt": 4000]
        )
        let backupZip = Backup.zip(Backup.markdownFiles(CardIndex([utf8Card])))
        let roundTripped = MarkdownImport.filesFromZip(backupZip)
        #expect(roundTripped.count == 1)
        #expect(roundTripped[0].text.contains("抹茶ラテ"))
    }

    @Test func parsesCaptureDeepLinks() {
        let url = URL(string: "notesapp://capture?title=Read%20Later&url=https%3A%2F%2Fexample.com&text=Interesting&vault=Reading&todo=1")!
        let parsed = Aliases.parseDeepLink(url)
        #expect(parsed == .capture(title: "Read Later", text: "Interesting", url: "https://example.com", vault: "Reading", todo: true))
    }
}
