import Foundation
@testable import Notes
@testable import NotesKit
import SwiftUI
import XCTest

#if os(iOS)
import UIKit
#else
import AppKit
#endif

@MainActor
final class ParityRound1Tests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!
    private var window: WindowState!
    private var savedCopyStyle: String?

    override func setUp() async throws {
        savedCopyStyle = UserDefaults.standard.string(forKey: CopyStyle.key)
        UserDefaults.standard.set(CopyStyle.rich.rawValue, forKey: CopyStyle.key)
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
        window = WindowState(persistsTabs: false)
        window.bind(to: model)
        window.attach(to: model)
    }

    override func tearDown() async throws {
        if let savedCopyStyle {
            UserDefaults.standard.set(savedCopyStyle, forKey: CopyStyle.key)
        } else {
            UserDefaults.standard.removeObject(forKey: CopyStyle.key)
        }
        window?.detach()
        window = nil
        if let model, let server {
            await NotesTestEnv.tearDown(model: model, server: server)
        }
    }

    // MARK: - #1 Map photo-vision, semantic & People search

    func testMapShelfFiltersPhotoHitsPerPhotoAndPreservesEntryPins() async throws {
        let acctId = model.accountId
        let vaultId = "vault-\(acctId)"
        server.withState { s in
            s.seq += 1
            s.records["c-trip"] = CardRecord(
                id: "c-trip",
                vault_id: vaultId,
                updated_at: 10_000,
                deleted: false,
                seq: s.seq,
                payload: """
                {
                  "type": "note",
                  "title": "",
                  "content": {
                    "type": "doc",
                    "content": [
                      {"type": "paragraph", "content": [{"type": "text", "text": "Weekend walk"}]},
                      {"type": "photo", "attrs": {"id": "p-dog", "place": {"lat": 37.77, "lng": -122.42}}},
                      {"type": "photo", "attrs": {"id": "p-lake", "place": {"lat": 37.78, "lng": -122.41}}}
                    ]
                  },
                  "location": {"lat": 37.76, "lng": -122.43},
                  "tags": [],
                  "createdAt": 10000
                }
                """
            )
            s.seq += 1
            s.records["c-other"] = CardRecord(
                id: "c-other",
                vault_id: vaultId,
                updated_at: 11_000,
                deleted: false,
                seq: s.seq,
                payload: """
                {
                  "type": "note",
                  "title": "",
                  "content": {
                    "type": "doc",
                    "content": [
                      {"type": "paragraph", "content": [{"type": "text", "text": "Coffee shop"}]},
                      {"type": "photo", "attrs": {"id": "p-latte", "place": {"lat": 37.79, "lng": -122.40}}}
                    ]
                  },
                  "tags": [],
                  "createdAt": 11000
                }
                """
            )
        }

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.card("c-trip") != nil && self.model.card("c-other") != nil
        }

        let filter = StreamFilter(across: true)

        // Photo-only match ("p-dog"): in Show == .photos, only the matching photo point survives (not sibling p-lake or p-latte).
        let photoOnly = MapShelf.points(filter, .photos, model, hits: [], photoHits: ["p-dog"])
        XCTAssertEqual(photoOnly.map(\.id), ["p-dog"])

        // Photo match in Show == .all keeps the matching photo point AND the card's entry pin, excluding sibling photo p-lake and c-other.
        let allShown = MapShelf.points(filter, .all, model, hits: [], photoHits: ["p-dog"])
        XCTAssertEqual(Set(allShown.map(\.id)), Set(["c-trip", "p-dog"]))

        // Text match on c-trip keeps every point on c-trip (entry + both photos).
        let textMatched = MapShelf.points(filter, .all, model, hits: ["c-trip"], photoHits: [])
        XCTAssertEqual(Set(textMatched.map(\.id)), Set(["c-trip", "p-dog", "p-lake"]))
    }

    // MARK: - #2 Command Palette query parsing & ranking

    func testCommandPaletteQueryAndRanking() {
        let normal = CommandPalette.parseQuery("  rail years  ")
        XCTAssertFalse(normal.onlyCommands)
        XCTAssertEqual(normal.text, "rail years")
        XCTAssertEqual(normal.words, ["rail", "years"])

        let slash = CommandPalette.parseQuery("  /board state ")
        XCTAssertTrue(slash.onlyCommands)
        XCTAssertEqual(slash.text, "board state")
        XCTAssertEqual(slash.words, ["board", "state"])

        let bareSlash = CommandPalette.parseQuery("/")
        XCTAssertTrue(bareSlash.onlyCommands)
        XCTAssertEqual(bareSlash.text, "")
        XCTAssertTrue(bareSlash.words.isEmpty)

        let commands: [CommandPalette.Command] = [
            .init(id: "featured", group: "Go to", label: "Settings", icon: "gear", keywords: "rail theme", featured: true) {},
            .init(id: "extra-keyword", group: "Display", label: "Photos: large", icon: "photo", keywords: "rail display", featured: false) {},
            .init(id: "extra-label", group: "Display", label: "Rail years: nearer years larger", icon: "slider.vertical.3", keywords: "scroll", featured: false) {},
        ]

        // Empty query without `/` lists only featured commands; `/` lists all commands.
        XCTAssertEqual(CommandPalette.rankCommands(commands, words: [], onlyCommands: false).map(\.id), ["featured"])
        XCTAssertEqual(CommandPalette.rankCommands(commands, words: [], onlyCommands: true).map(\.id), ["featured", "extra-keyword", "extra-label"])

        // Multi-word & label-priority ranking: label matches rank ahead of keyword-only matches.
        let ranked = CommandPalette.rankCommands(commands, words: ["rail"], onlyCommands: false)
        XCTAssertEqual(ranked.first?.id, "extra-label")
        XCTAssertEqual(ranked.count, 3)

        // Filtering/sorting/boarding from a cross-space page stamps homeSpace so HomeSpace doesn't drop the filter.
        let fromPhotos = StreamFilter(across: true)
        let narrowed = CommandPalette.journalFilter(from: fromPhotos, homeSpace: "v-home") {
            $0.has = .code
        }
        XCTAssertEqual(narrowed.vaultId, "v-home")
        XCTAssertEqual(narrowed.has, .code)
        XCTAssertFalse(narrowed.across)
        XCTAssertFalse(narrowed.mixesSpaces)

        // A filter with a status (Today) does not mix spaces, so it keeps vaultId nil across spaces.
        let dueToday = CommandPalette.journalFilter(from: fromPhotos, homeSpace: "v-home") {
            $0.status = .today
        }
        XCTAssertNil(dueToday.vaultId)
        XCTAssertEqual(dueToday.status, .today)
    }

    // MARK: - #4 Post-copy style switcher & plain-text detection

    func testPlainTextVsFormattedCopyStyleOffer() async throws {
        let acctId = model.accountId
        let vaultId = "vault-\(acctId)"
        server.withState { s in
            s.seq += 1
            s.records["c-plain"] = CardRecord(
                id: "c-plain",
                vault_id: vaultId,
                updated_at: 20_000,
                deleted: false,
                seq: s.seq,
                payload: #"{"type":"note","title":"","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Just plain words"}]}]},"tags":[],"createdAt":20000}"#
            )
            s.seq += 1
            s.records["c-plain-photo"] = CardRecord(
                id: "c-plain-photo",
                vault_id: vaultId,
                updated_at: 20_500,
                deleted: false,
                seq: s.seq,
                payload: #"{"type":"note","title":"","content":{"type":"doc","content":[{"type":"photo","attrs":{"id":"p1"}},{"type":"paragraph","content":[{"type":"text","text":"Caption only"}]}]},"tags":[],"createdAt":20500}"#
            )
            s.seq += 1
            s.records["c-rich"] = CardRecord(
                id: "c-rich",
                vault_id: vaultId,
                updated_at: 21_000,
                deleted: false,
                seq: s.seq,
                payload: #"{"type":"note","title":"Meeting","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Important","marks":[{"type":"bold"}]}]}]},"tags":[],"createdAt":21000}"#
            )
            s.seq += 1
            s.records["c-todo"] = CardRecord(
                id: "c-todo",
                vault_id: vaultId,
                updated_at: 22_000,
                deleted: false,
                seq: s.seq,
                payload: #"{"type":"todo","title":"Buy milk","status":"open","content":{"type":"doc","content":[]},"tags":[],"createdAt":22000}"#
            )
        }

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.card("c-plain") != nil
                && self.model.card("c-plain-photo") != nil
                && self.model.card("c-rich") != nil
                && self.model.card("c-todo") != nil
        }

        let plain = try XCTUnwrap(model.card("c-plain"))
        let plainPhoto = try XCTUnwrap(model.card("c-plain-photo"))
        let rich = try XCTUnwrap(model.card("c-rich"))
        let todo = try XCTUnwrap(model.card("c-todo"))

        XCTAssertTrue(Clipboard.isPlainText([plain]))
        XCTAssertTrue(Clipboard.isPlainText([plain, plainPhoto]))
        XCTAssertFalse(Clipboard.isPlainText([rich]))
        XCTAssertFalse(Clipboard.isPlainText([todo]))

        // Copying a plain note shows a simple toast with no Copy as switcher.
        Clipboard.copyEntry(plain, model: model)
        XCTAssertEqual(model.toast?.message, "Copied")
        XCTAssertNil(model.toast?.copyMenu)
        XCTAssertNil(model.copyOffer)

        // Copying a formatted note shows "Copied as rich text" with a Copy as menu and CopyOffer.
        Clipboard.copyEntry(rich, model: model)
        XCTAssertEqual(model.toast?.message, "Copied as rich text")
        XCTAssertEqual(model.toast?.copyMenu?.current, .rich)
        XCTAssertEqual(model.copyOffer?.cardId, rich.id)
        XCTAssertEqual(model.copyOffer?.style, .rich)

        // Switching to Markdown via the menu re-copies as Markdown and updates the toast & CopyOffer.
        model.toast?.copyMenu?.pick(.markdown)
        XCTAssertEqual(model.toast?.message, "Copied as Markdown")
        XCTAssertEqual(model.toast?.copyMenu?.current, .markdown)
        XCTAssertEqual(model.copyOffer?.style, .markdown)

        // Silent copy (Cut) clears CopyOffer and leaves toast unchanged.
        let prevToastId = model.toast?.id
        Clipboard.copyEntries([todo], model: model, announce: false)
        XCTAssertNil(model.copyOffer)
        XCTAssertEqual(model.toast?.id, prevToastId)

        // Selected words: plain words show plain toast; formatted words offer Copy as menu.
        Clipboard.copyWords("just words", model: model)
        XCTAssertEqual(model.toast?.message, "Copied")
        XCTAssertNil(model.toast?.copyMenu)

        Clipboard.copyWords("important", markdown: "**important**", model: model)
        XCTAssertEqual(model.toast?.message, "Copied as rich text")
        XCTAssertEqual(model.toast?.copyMenu?.current, .rich)
        model.toast?.copyMenu?.pick(.markdown)
        XCTAssertEqual(model.toast?.message, "Copied as Markdown")
        XCTAssertEqual(model.toast?.copyMenu?.current, .markdown)
    }

    // MARK: - #5 iOS IOSBubbleWords formatting preservation

    #if os(iOS)
    func testIOSBubbleWordsPreservesFormatting() {
        var text = AttributedString("Bold ")
        text.font = .body.bold()
        var struck = AttributedString("Struck ")
        struck.strikethroughStyle = .single
        var code = AttributedString("code")
        code.font = .system(.callout, design: .monospaced)
        text += struck
        text += code

        let fontContext = EnvironmentValues().fontResolutionContext
        let converted = IOSBubbleWords.uiKit(text, fontContext: fontContext)
        XCTAssertEqual(converted.string, "Bold Struck code")

        let boldFont = converted.attribute(.font, at: 0, effectiveRange: nil) as? UIFont
        XCTAssertTrue(boldFont?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)

        let strike = converted.attribute(.strikethroughStyle, at: 5, effectiveRange: nil) as? Int
        XCTAssertEqual(strike, NSUnderlineStyle.single.rawValue)

        let codeFont = converted.attribute(.font, at: 12, effectiveRange: nil) as? UIFont
        XCTAssertTrue(codeFont?.fontDescriptor.symbolicTraits.contains(.traitMonoSpace) == true)
    }
    #endif
}
