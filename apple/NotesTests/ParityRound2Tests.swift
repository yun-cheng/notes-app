import Foundation
@testable import Notes
@testable import NotesKit
import SwiftUI
import XCTest

@MainActor
final class ParityRound2Tests: XCTestCase {

    // MARK: - CodeHighlight language catalog

    func testAllLanguagesMatchesWebCatalogAndResolvesAliases() {
        XCTAssertEqual(CodeHighlight.allLanguages.count, 26)
        XCTAssertEqual(CodeHighlight.allLanguages.first?.id, "c")
        XCTAssertEqual(CodeHighlight.allLanguages.last?.id, "yaml")

        XCTAssertEqual(CodeHighlight.canonicalLanguage("js"), "javascript")
        XCTAssertEqual(CodeHighlight.languageLabel("js"), "JavaScript")
        XCTAssertEqual(CodeHighlight.canonicalLanguage("py"), "python")
        XCTAssertEqual(CodeHighlight.languageLabel("sh"), "Shell")
        XCTAssertEqual(CodeHighlight.canonicalLanguage("txt"), "plaintext")
        XCTAssertEqual(CodeHighlight.languageLabel("txt"), "Plain text")
        XCTAssertNil(CodeHighlight.canonicalLanguage("   "))
        XCTAssertEqual(CodeHighlight.languageLabel("zig"), "zig")
    }

    // MARK: - DocPart splitting & codeBlock serialization

    func testDocPartSplitsCodeBlocksAndAppendsTrailingText() {
        let doc: JSONValue = [
            "type": "doc",
            "content": [
                ["type": "paragraph", "content": [["type": "text", "text": "Intro line"]]],
                [
                    "type": "codeBlock",
                    "attrs": ["language": "swift"],
                    "content": [["type": "text", "text": "let x = 1\n    let y = 2"]],
                ],
            ],
        ]

        let parts = DocPart.split(doc, inline: true, titleOf: { _, label in label }, showHidden: false)
        XCTAssertEqual(parts.count, 3)
        XCTAssertTrue(parts[0].isText)
        XCTAssertEqual(String(parts[0].doc.text.characters), "Intro line")

        XCTAssertFalse(parts[1].isText)
        XCTAssertEqual(parts[1].codeBlock?.language, "swift")
        XCTAssertEqual(parts[1].codeBlock?.code, "let x = 1\n    let y = 2")

        // Trailing text stretch so the user can always tap below a code block to keep typing.
        XCTAssertTrue(parts[2].isText)
        XCTAssertEqual(String(parts[2].doc.text.characters), "")
    }

    func testCodeBlockNodeSerializesAutoAndExplicitLanguage() {
        let autoNode = DocEditor.codeBlockNode(language: "  ", code: "echo hi")
        XCTAssertEqual(autoNode["type"]?.stringValue, "codeBlock")
        XCTAssertEqual(autoNode["attrs"]?["language"], .null)
        XCTAssertEqual(autoNode["content"]?.arrayValue?.first?["text"]?.stringValue, "echo hi")

        let explicitNode = DocEditor.codeBlockNode(language: "python", code: "")
        XCTAssertEqual(explicitNode["attrs"]?["language"]?.stringValue, "python")
        XCTAssertNil(explicitNode["content"])
    }

    // MARK: - Backtick inline-code auto-conversion

    func testConvertInlineBackticksFormatsCodeAndIgnoresFences() {
        let fontContext = EnvironmentValues().fontResolutionContext

        // Single backticks wrap inline code and strip the backticks.
        var text = AttributedString("Run `swift test`")
        text.font = DocText.bodyFont
        var sel = AttributedTextSelection(range: text.endIndex..<text.endIndex)
        XCTAssertTrue(DocEditor.convertInlineBackticks(in: &text, selection: &sel, fontContext: fontContext))
        XCTAssertEqual(String(text.characters), "Run swift test")

        let codeStart = text.characters.index(text.startIndex, offsetBy: 4)
        let codeRun = text[codeStart..<text.endIndex].runs.first
        let resolved = codeRun?.font?.resolve(in: fontContext)
        XCTAssertTrue(resolved?.isMonospaced == true)
        XCTAssertEqual(codeRun?.foregroundColor, Theme.text)

        // Triple backticks (code fence) must NOT convert to inline code.
        var fence = AttributedString("```")
        fence.font = DocText.bodyFont
        var fenceSel = AttributedTextSelection(range: fence.endIndex..<fence.endIndex)
        XCTAssertFalse(DocEditor.convertInlineBackticks(in: &fence, selection: &fenceSel, fontContext: fontContext))
        XCTAssertEqual(String(fence.characters), "```")

        // Whitespace-only backticks must NOT convert.
        var blank = AttributedString("`   `")
        blank.font = DocText.bodyFont
        var blankSel = AttributedTextSelection(range: blank.endIndex..<blank.endIndex)
        XCTAssertFalse(DocEditor.convertInlineBackticks(in: &blank, selection: &blankSel, fontContext: fontContext))

        // Double backticks and cross-line backticks must NOT convert.
        var doubled = AttributedString("``foo``")
        doubled.font = DocText.bodyFont
        var doubledSel = AttributedTextSelection(range: doubled.endIndex..<doubled.endIndex)
        XCTAssertFalse(DocEditor.convertInlineBackticks(in: &doubled, selection: &doubledSel, fontContext: fontContext))

        var crossLine = AttributedString("`foo\nbar`")
        crossLine.font = DocText.bodyFont
        var crossLineSel = AttributedTextSelection(range: crossLine.endIndex..<crossLine.endIndex)
        XCTAssertFalse(DocEditor.convertInlineBackticks(in: &crossLine, selection: &crossLineSel, fontContext: fontContext))
    }

    func testSingleInsertedCharAndCodeFenceParsing() {
        let appended = DocEditor.singleInsertedChar(old: AttributedString("abc"), new: AttributedString("abc`"))
        XCTAssertEqual(appended?.offset, 3)
        XCTAssertEqual(appended?.char, "`")

        let middle = DocEditor.singleInsertedChar(old: AttributedString("ac"), new: AttributedString("abc"))
        XCTAssertEqual(middle?.offset, 1)
        XCTAssertEqual(middle?.char, "b")

        // Replacements, multi-char inserts, and deletions must return nil.
        XCTAssertNil(DocEditor.singleInsertedChar(old: AttributedString("ab"), new: AttributedString("axy")))
        XCTAssertNil(DocEditor.singleInsertedChar(old: AttributedString("a"), new: AttributedString("abc")))
        XCTAssertNil(DocEditor.singleInsertedChar(old: AttributedString("ab"), new: AttributedString("a")))

        XCTAssertEqual(DocEditor.parseCodeFence("```"), CodeBlockState(language: nil, code: ""))
        XCTAssertEqual(DocEditor.parseCodeFence("```swift"), CodeBlockState(language: "swift", code: ""))
        XCTAssertEqual(DocEditor.parseCodeFence("```  python  "), CodeBlockState(language: "python", code: ""))
        XCTAssertNil(DocEditor.parseCodeFence("```not a lang"))
        XCTAssertNil(DocEditor.parseCodeFence("``swift"))
    }

    // MARK: - Code block insertion split

    func testCodeBlockSplitKeepsSurroundingText() {
        // A fresh block (fence or `/code`) at the start of a line keeps that line's text after it.
        let fenced = AttributedString("prev\nfoo\nbar")
        let atFoo = fenced.characters.index(fenced.startIndex, offsetBy: 5)
        let fresh = DocEditor.codeBlockSplit(fenced, selection: AttributedTextSelection(range: atFoo..<atFoo), initialCode: "")
        XCTAssertEqual(fresh.before.map { String($0.characters) }, "prev")
        XCTAssertEqual(fresh.code, "")
        XCTAssertEqual(fresh.after.map { String($0.characters) }, "foo\nbar")

        // Without initial code, the cursor's line becomes the block.
        let wrapped = DocEditor.codeBlockSplit(fenced, selection: AttributedTextSelection(range: atFoo..<atFoo), initialCode: nil)
        XCTAssertEqual(wrapped.before.map { String($0.characters) }, "prev")
        XCTAssertEqual(wrapped.code, "foo")
        XCTAssertEqual(wrapped.after.map { String($0.characters) }, "bar")

        // At the very end there's no text after.
        let atEnd = AttributedString("prev\n")
        let tail = DocEditor.codeBlockSplit(atEnd, selection: AttributedTextSelection(range: atEnd.endIndex..<atEnd.endIndex), initialCode: "")
        XCTAssertEqual(tail.before.map { String($0.characters) }, "prev")
        XCTAssertNil(tail.after)
    }

    // MARK: - Slash-insert trigger & item matching

    func testSlashTriggerAndItemMatching() {
        let slashOnly = AttributedString("/")
        let hit0 = DocEditor.slashTrigger(in: slashOnly, selection: AttributedTextSelection(range: slashOnly.endIndex..<slashOnly.endIndex))
        XCTAssertEqual(hit0?.query, "")
        XCTAssertEqual(DocSlashItem.matching("", canAddPhoto: true).count, 9)
        XCTAssertEqual(DocSlashItem.matching("", canAddPhoto: false).count, 8)

        let codeSlash = AttributedString("First line\n/co")
        let hit1 = DocEditor.slashTrigger(in: codeSlash, selection: AttributedTextSelection(range: codeSlash.endIndex..<codeSlash.endIndex))
        XCTAssertEqual(hit1?.query, "co")
        XCTAssertTrue(DocSlashItem.matching("co", canAddPhoto: true).contains(.codeBlock))

        let linkItems = DocSlashItem.matching("link", canAddPhoto: true)
        XCTAssertEqual(linkItems, [.noteLink])

        // Mid-line, spaced, or non-empty range selections must not trigger the menu.
        let midLine = AttributedString("hello /code")
        XCTAssertNil(DocEditor.slashTrigger(in: midLine, selection: AttributedTextSelection(range: midLine.endIndex..<midLine.endIndex)))

        let spaced = AttributedString("/code block")
        XCTAssertNil(DocEditor.slashTrigger(in: spaced, selection: AttributedTextSelection(range: spaced.endIndex..<spaced.endIndex)))

        let ranged = AttributedString("/code")
        XCTAssertNil(DocEditor.slashTrigger(in: ranged, selection: AttributedTextSelection(range: ranged.startIndex..<ranged.endIndex)))
    }

    // MARK: - DocEditor.dress dark-mode foreground colors

    func testDressPreservesLinkAccentHeadingMarksAndHiddenRunsWhileDefaultingPlainText() throws {
        func color(of substring: String, in text: AttributedString) throws -> Color? {
            let range = try XCTUnwrap(text.range(of: substring))
            return text[range].runs.first?.foregroundColor
        }

        var text = AttributedString("## Title\n☑ Done\nPlain ")
        var link = AttributedString("Example")
        link.link = URL(string: "https://example.com")
        let tail = AttributedString(" ")
        var hidden = AttributedString("secret")
        hidden.backgroundColor = DocText.hiddenTint
        text += link + tail + hidden

        var masked = text
        DocEditor.dress(&masked, showHidden: false)

        XCTAssertEqual(try color(of: "## ", in: masked), .clear)
        XCTAssertEqual(try color(of: "Title", in: masked), Theme.text)
        XCTAssertEqual(try color(of: "☑", in: masked), Theme.accent)
        XCTAssertEqual(try color(of: "Example", in: masked), Theme.accent)
        XCTAssertEqual(try color(of: "Plain", in: masked), Theme.text)
        XCTAssertEqual(try color(of: "secret", in: masked), .clear)

        var revealed = text
        DocEditor.dress(&revealed, showHidden: true)
        XCTAssertEqual(try color(of: "secret", in: revealed), Theme.text)
    }

    // MARK: - SpaceAvatar resolution & locked/hidden privacy

    func testSpaceAvatarResolutionAndLockedHiddenPrivacy() {
        func makeSpace(
            id: String,
            name: String,
            members: Int = 1,
            peer: Vault.Peer? = nil,
            icon: String? = nil,
            hidden: Bool = false,
            lockedDisplay: Vault.LockedDisplay? = nil
        ) -> Vault {
            var vault = FakeNotesHttpServer.makeVault(
                id: id,
                name: name,
                ownerId: "u-me",
                lock: (hidden || lockedDisplay != nil) ? .pin : .none,
                hidden: hidden,
                members: members,
                chat: icon.map { Vault.ChatSettings(icon: $0) }
            )
            vault.peer = peer
            vault.locked_display = lockedDisplay
            return vault
        }

        let sam = Vault.Peer(id: "u-sam", name: "Sam", picture: "https://example.com/sam.png")

        // Peer-named 1:1 DM (case-insensitive, trimmed) resolves to the peer's avatar.
        let dm = makeSpace(id: "v-dm", name: "  sam ", members: 2, peer: sam)
        XCTAssertEqual(SpaceAvatar.resolve(vault: dm, locked: false), .peer(sam))

        // Topical 2-member shared space and multi-member shared space resolve to per-space monograms.
        let family = makeSpace(id: "v-family", name: "Family", members: 2, peer: sam)
        XCTAssertEqual(SpaceAvatar.resolve(vault: family, locked: false), .monogram(id: "v-family", name: "Family"))

        let work = makeSpace(id: "v-work", name: "Work", members: 4)
        XCTAssertEqual(SpaceAvatar.resolve(vault: work, locked: false), .monogram(id: "v-work", name: "Work"))

        // Personal 1-member space without emoji or Telegram photo stays on the fallback icon.
        let personal = makeSpace(id: "v-me", name: "Personal", members: 1)
        XCTAssertEqual(SpaceAvatar.resolve(vault: personal, locked: false), .fallback)

        // Blank space + blank peer names must never match as a peer-named DM.
        let blankPeer = Vault.Peer(id: "u-blank", name: "   ")
        let blankDm = makeSpace(id: "v-blank", name: "  ", members: 2, peer: blankPeer)
        XCTAssertEqual(SpaceAvatar.resolve(vault: blankDm, locked: false), .monogram(id: "v-blank", name: "  "))

        // Custom emoji takes precedence over Telegram avatar, DM peer, and shared monogram.
        let emojiSpace = makeSpace(id: "v-emoji", name: "Sam", members: 2, peer: sam, icon: "🏡")
        XCTAssertEqual(SpaceAvatar.resolve(vault: emojiSpace, locked: false, hasTelegramAvatar: true), .emoji("🏡"))

        // Linked Telegram avatar takes precedence over peer/monogram when unlocked and no custom emoji is set.
        XCTAssertEqual(SpaceAvatar.resolve(vault: dm, locked: false, hasTelegramAvatar: true), .telegram)

        // Locked padlock mode overrides emoji, Telegram photo, and peer avatar.
        let padlock = makeSpace(
            id: "v-lock",
            name: "Sam",
            members: 2,
            peer: sam,
            icon: "🏡",
            lockedDisplay: Vault.LockedDisplay(mode: .locked)
        )
        XCTAssertEqual(SpaceAvatar.resolve(vault: padlock, locked: true, hasTelegramAvatar: true), .lock)

        // Disguised locked spaces use the disguise emoji if configured, otherwise neutral fallback (never peer/monogram/Telegram).
        let disguisedIcon = makeSpace(
            id: "v-disguise-icon",
            name: "Sam",
            members: 2,
            peer: sam,
            lockedDisplay: Vault.LockedDisplay(mode: .disguise, name: "Groceries", icon: "🛒")
        )
        XCTAssertEqual(SpaceAvatar.resolve(vault: disguisedIcon, locked: true, hasTelegramAvatar: true), .emoji("🛒"))

        let disguisedPlain = makeSpace(
            id: "v-disguise-plain",
            name: "Sam",
            members: 2,
            peer: sam,
            lockedDisplay: Vault.LockedDisplay(mode: .disguise, name: "Groceries")
        )
        XCTAssertEqual(SpaceAvatar.resolve(vault: disguisedPlain, locked: true, hasTelegramAvatar: true), .fallback)

        // Locked + hidden spaces MUST always return `.fallback` (never leak peer, monogram, emoji, or Telegram photo)
        // on both peer-named DMs and topical shared spaces, while resolving normally once unlocked.
        let hiddenDm = makeSpace(id: "v-hidden-dm", name: "Sam", members: 2, peer: sam, hidden: true)
        XCTAssertEqual(SpaceAvatar.resolve(vault: hiddenDm, locked: true), .fallback)
        XCTAssertEqual(SpaceAvatar.resolve(vault: hiddenDm, locked: true, hasTelegramAvatar: true), .fallback)
        XCTAssertEqual(SpaceAvatar.resolve(vault: hiddenDm, locked: false), .peer(sam))

        let hiddenShared = makeSpace(id: "v-hidden-shared", name: "Family", members: 3, icon: "🏡", hidden: true)
        XCTAssertEqual(SpaceAvatar.resolve(vault: hiddenShared, locked: true), .fallback)
        XCTAssertEqual(SpaceAvatar.resolve(vault: hiddenShared, locked: true, hasTelegramAvatar: true), .fallback)
        XCTAssertEqual(SpaceAvatar.resolve(vault: hiddenShared, locked: false), .emoji("🏡"))

        let hiddenSharedMonogram = makeSpace(id: "v-hidden-monogram", name: "Work", members: 4, hidden: true)
        XCTAssertEqual(SpaceAvatar.resolve(vault: hiddenSharedMonogram, locked: true), .fallback)
        XCTAssertEqual(SpaceAvatar.resolve(vault: hiddenSharedMonogram, locked: false), .monogram(id: "v-hidden-monogram", name: "Work"))
    }

    // MARK: - Search result highlighting

    func testSearchHighlightTermsAndHighlightedSearchText() {
        func highlightedSegments(in attr: AttributedString) -> [String] {
            attr.runs
                .filter { $0.backgroundColor == Theme.accentSoft }
                .map { String(attr[$0.range].characters) }
        }

        // Deterministic order, lowercased, and deduplicated.
        XCTAssertEqual(searchHighlightTerms(for: "Plan planning PLAN café"), ["plan", "planning", "café"])
        XCTAssertEqual(searchHighlightTerms(for: "   "), [])

        // Case- and diacritic-insensitive matching highlights every occurrence with expected colors.
        let accented = highlightedSearchText("Café résumé plan", terms: ["cafe", "RESUME"])
        XCTAssertEqual(String(accented.characters), "Café résumé plan")
        XCTAssertEqual(highlightedSegments(in: accented), ["Café", "résumé"])
        for run in accented.runs where run.backgroundColor == Theme.accentSoft {
            XCTAssertEqual(run.foregroundColor, Theme.text)
        }

        // Overlapping ("plan", "planning") and adjacent ("foo", "bar") matches merge into single highlighted runs.
        let overlapping = highlightedSearchText("Project planning plan", terms: ["plan", "planning"])
        XCTAssertEqual(String(overlapping.characters), "Project planning plan")
        XCTAssertEqual(highlightedSegments(in: overlapping), ["planning", "plan"])

        let adjacent = highlightedSearchText("prefix foobar suffix", terms: ["foo", "bar"])
        XCTAssertEqual(String(adjacent.characters), "prefix foobar suffix")
        XCTAssertEqual(highlightedSegments(in: adjacent), ["foobar"])

        // Turkish dotted capital İ expands in UTF-16 when lowercased; indexing against the original string stays safe and aligned.
        let turkish = highlightedSearchText("İstanbul plan Café", terms: ["istanbul", "plan"])
        XCTAssertEqual(String(turkish.characters), "İstanbul plan Café")
        XCTAssertEqual(highlightedSegments(in: turkish), ["İstanbul", "plan"])

        // Empty terms, empty query tokens, and empty text return unhighlighted text unchanged.
        let noTerms = highlightedSearchText("Plain text", terms: [])
        XCTAssertEqual(String(noTerms.characters), "Plain text")
        XCTAssertTrue(highlightedSegments(in: noTerms).isEmpty)

        let blankTerms = highlightedSearchText("Plain text", terms: [""])
        XCTAssertEqual(String(blankTerms.characters), "Plain text")
        XCTAssertTrue(highlightedSegments(in: blankTerms).isEmpty)

        let emptyText = highlightedSearchText("", terms: ["plan"])
        XCTAssertEqual(String(emptyText.characters), "")
        XCTAssertTrue(highlightedSegments(in: emptyText).isEmpty)
    }
}
