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

        XCTAssertEqual(try color(of: "##", in: masked), .clear)
        XCTAssertEqual(try color(of: "Title", in: masked), Theme.text)
        XCTAssertEqual(try color(of: "☑", in: masked), Theme.accent)
        XCTAssertEqual(try color(of: "Example", in: masked), Theme.accent)
        XCTAssertEqual(try color(of: "Plain", in: masked), Theme.text)
        XCTAssertEqual(try color(of: "secret", in: masked), .clear)

        var revealed = text
        DocEditor.dress(&revealed, showHidden: true)
        XCTAssertEqual(try color(of: "secret", in: revealed), Theme.text)
    }
}
