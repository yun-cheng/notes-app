import NotesKit
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// How copied entries or words reach other apps, matching the web's Copy as (`clipboardPrefs.ts`): formatted rich
/// text, Markdown, or plain words. Settings picks the default on this device; copying formatted entries offers the
/// other styles for 10 seconds without changing the default.
enum CopyStyle: String, CaseIterable, Identifiable {
    case rich, markdown, plain

    static let key = "copyStyle"
    static var chosen: CopyStyle { CopyStyle(rawValue: UserDefaults.standard.string(forKey: key) ?? "") ?? .rich }

    var id: String { rawValue }

    var label: String {
        switch self {
        case .rich: "Rich text"
        case .markdown: "Markdown"
        case .plain: "Plain text"
        }
    }

    /// As the web's `COPY_WORDS`: "Copied as rich text", "Copied as Markdown", "Copied as plain text".
    var words: String {
        switch self {
        case .rich: "as rich text"
        case .markdown: "as Markdown"
        case .plain: "as plain text"
        }
    }
}

/// Active post-copy style offer kept for 10 seconds after copying formatted entries (used by `CopyCorner` on macOS).
struct CopyOffer: Equatable {
    let id = UUID()
    let cardId: String?
    let style: CopyStyle
    let reapply: @MainActor (CopyStyle) -> Void

    static func == (a: CopyOffer, b: CopyOffer) -> Bool {
        a.id == b.id && a.cardId == b.cardId && a.style == b.style
    }
}

/// Shared "Copy as" menu options (used in `ToastView` and macOS `CopyCorner`).
struct CopyStyleMenuItems: View {
    let current: CopyStyle
    let pick: @MainActor (CopyStyle) -> Void

    var body: some View {
        ForEach(CopyStyle.allCases) { style in
            Button {
                pick(style)
            } label: {
                if style == current {
                    Label(style.label, systemImage: "checkmark")
                } else {
                    Text(style.label)
                }
            }
        }
    }
}

/// How text pasted into an editor comes in, as the web's Paste as (`clipboardStyle.ts`): with the formatting it was
/// copied with, read as Markdown, or as plain words. Settings picks the one each paste starts in, on this device, and
/// after a paste the editor offers the others that would come out differently. Code blocks take text as it is.
enum PasteStyle: String, CaseIterable, Identifiable {
    case rich, markdown, plain

    static let key = "pasteStyle"
    static var chosen: PasteStyle { PasteStyle(rawValue: UserDefaults.standard.string(forKey: key) ?? "") ?? .rich }

    var id: String { rawValue }

    var label: String {
        switch self {
        case .rich: "Keep formatting"
        case .markdown: "Markdown"
        case .plain: "Plain text"
        }
    }

    /// As the web's `PASTE_WORDS`: "Pasted with formatting".
    var words: String {
        switch self {
        case .rich: "with formatting"
        case .markdown: "as Markdown"
        case .plain: "as plain text"
        }
    }

    /// Settings' note for the style picked, the web's words.
    var note: String {
        switch self {
        case .rich: "Pasted text keeps the formatting it was copied with."
        case .markdown: "Pasted text is read as Markdown, so **bold**, # headings and - lists become formatting."
        case .plain: "Pasted text comes in as plain words, without its formatting."
        }
    }
}

/// A pasted stretch captured directly from what the editor received (never reading the system clipboard after the fact,
/// so iOS never shows an "Allow Paste?" prompt).
struct PastedClip {
    let text: String
    /// Normalized rich text when the paste carried formatting or list markers; nil for unformatted text.
    let rich: AttributedString?
    /// Whether reading `text` as Markdown produces formatting beyond plain paragraphs.
    let hasMarkdown: Bool

    init(inserted: AttributedString, fontContext: Font.Context) {
        let rawText = String(inserted.characters).replacingOccurrences(of: "\r\n", with: "\n")
        self.text = rawText
        let (normalized, formatted) = Self.normalize(inserted, fontContext: fontContext)
        self.rich = formatted ? normalized : nil
        self.hasMarkdown = Self.hasMarkdownSyntax(rawText)
    }

    init(text: String, rich: AttributedString?) {
        let normalizedText = text.replacingOccurrences(of: "\r\n", with: "\n")
        self.text = normalizedText
        self.rich = rich
        self.hasMarkdown = Self.hasMarkdownSyntax(normalizedText)
    }

    /// Reads formatted RTF/HTML from an explicit user Paste action (never called outside a paste handler).
    @MainActor
    static func fromPasteboard() -> PastedClip? {
        #if os(macOS)
        let board = NSPasteboard.general
        guard let text = board.string(forType: .string), !text.isEmpty else { return nil }
        let rtf = board.data(forType: .rtf).flatMap { NSAttributedString(rtf: $0, documentAttributes: nil) }
        let html = rtf == nil ? board.data(forType: .html).flatMap { NSAttributedString(html: $0, documentAttributes: nil) } : nil
        let rich = (rtf ?? html).flatMap { Self.normalizeNS($0) }
        return PastedClip(text: text, rich: rich)
        #else
        let board = UIPasteboard.general
        guard let text = board.string, !text.isEmpty else { return nil }
        func read(_ type: String, _ kind: NSAttributedString.DocumentType) -> NSAttributedString? {
            board.data(forPasteboardType: type).flatMap { try? NSAttributedString(data: $0, options: [.documentType: kind], documentAttributes: nil) }
        }
        let rich = (read("public.rtf", .rtf) ?? read("public.html", .html)).flatMap { Self.normalizeNS($0) }
        return PastedClip(text: text, rich: rich)
        #endif
    }

    /// The clip in one style, as `DocEditor` holds text (`DocText`).
    @MainActor
    func styled(_ style: PasteStyle, titleOf: @escaping (String, String) -> String) -> AttributedString {
        switch style {
        case .plain:
            return Self.plain(text)
        case .markdown:
            return Self.trimmed(DocText(doc: MarkdownImport.doc(text), titleOf: titleOf).text)
        case .rich:
            return rich ?? Self.plain(text)
        }
    }

    /// The styles that would paste differently, the chosen one first: rich text with no formatting is plain text,
    /// and so is Markdown with no marks in it, as the web offers them.
    func distinct(from chosen: PasteStyle) -> [PasteStyle] {
        func kind(_ s: PasteStyle) -> PasteStyle {
            switch s {
            case .rich: rich == nil ? .plain : .rich
            case .markdown: hasMarkdown ? .markdown : .plain
            case .plain: .plain
            }
        }
        var seen: [PasteStyle] = []
        var out: [PasteStyle] = []
        for s in [chosen] + PasteStyle.allCases where s != chosen || out.isEmpty {
            let k = kind(s)
            if !seen.contains(k) { seen.append(k); out.append(s) }
        }
        return out
    }

    static func plain(_ text: String) -> AttributedString {
        var a = AttributedString(text.replacingOccurrences(of: "\r\n", with: "\n"))
        a.font = DocText.bodyFont
        return a
    }

    static func plainDoc(_ text: String) -> JSONValue {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        return .object(["type": "doc", "content": .array(lines.map { line in
            line.isEmpty ? ["type": "paragraph"] : ["type": "paragraph", "content": [["type": "text", "text": .string(line)]]]
        })])
    }

    static func hasMarkdownSyntax(_ text: String) -> Bool {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return MarkdownImport.doc(text) != plainDoc(text)
    }

    private static func trimmed(_ a: AttributedString) -> AttributedString {
        var a = a
        while let last = a.characters.last, last == "\n" { a.removeSubrange(a.characters.index(before: a.endIndex)..<a.endIndex) }
        return a
    }

    /// Normalizes formatting already pasted into a SwiftUI `AttributedString`: keeps bold, italic, monospaced,
    /// underline, strikethrough, links and list markers while stripping foreign fonts and colors.
    private static func normalize(_ source: AttributedString, fontContext: Font.Context) -> (AttributedString, Bool) {
        var out = AttributedString()
        var formatted = false
        for run in source.runs {
            let chunk = String(source[run.range].characters).replacingOccurrences(of: "\r\n", with: "\n")
            guard !chunk.isEmpty else { continue }
            var piece = AttributedString(chunk)
            var font = DocText.bodyFont
            if let f = run.font {
                let r = f.resolve(in: fontContext)
                if r.isBold { font = font.bold(); formatted = true }
                if r.isItalic { font = font.italic(); formatted = true }
                if r.isMonospaced { font = font.monospaced(); formatted = true }
            }
            piece.font = font
            if run.underlineStyle != nil, run.link == nil { piece.underlineStyle = .single; formatted = true }
            if run.strikethroughStyle != nil { piece.strikethroughStyle = .single; formatted = true }
            if let link = run.link { piece.link = link; formatted = true }
            out += piece
        }
        let (converted, hadList) = normalizeListMarkers(out)
        return (trimmed(converted), formatted || hadList)
    }

    /// Normalizes an AppKit/UIKit `NSAttributedString` from an explicit Paste action.
    private static func normalizeNS(_ source: NSAttributedString) -> AttributedString? {
        var out = AttributedString()
        var formatted = false
        let whole = NSRange(location: 0, length: source.length)
        source.enumerateAttributes(in: whole) { attributes, range, _ in
            let chunk = (source.string as NSString).substring(with: range).replacingOccurrences(of: "\r\n", with: "\n")
            guard !chunk.isEmpty else { return }
            var piece = AttributedString(chunk)
            var font = DocText.bodyFont
            #if os(macOS)
            let traits = (attributes[.font] as? NSFont)?.fontDescriptor.symbolicTraits ?? []
            if traits.contains(.bold) { font = font.bold(); formatted = true }
            if traits.contains(.italic) { font = font.italic(); formatted = true }
            if traits.contains(.monoSpace) { font = font.monospaced(); formatted = true }
            #else
            let traits = (attributes[.font] as? UIFont)?.fontDescriptor.symbolicTraits ?? []
            if traits.contains(.traitBold) { font = font.bold(); formatted = true }
            if traits.contains(.traitItalic) { font = font.italic(); formatted = true }
            if traits.contains(.traitMonoSpace) { font = font.monospaced(); formatted = true }
            #endif
            piece.font = font
            if let u = attributes[.underlineStyle] as? Int, u != 0, attributes[.link] == nil { piece.underlineStyle = .single; formatted = true }
            if let s = attributes[.strikethroughStyle] as? Int, s != 0 { piece.strikethroughStyle = .single; formatted = true }
            if let link = attributes[.link] as? URL ?? (attributes[.link] as? String).flatMap(URL.init(string:)) { piece.link = link; formatted = true }
            out += piece
        }
        let (converted, hadList) = normalizeListMarkers(out)
        return (formatted || hadList) ? trimmed(converted) : nil
    }

    /// Turns pasted tab-delimited bullets/numbers (`\t•\t`, `1.\t`) into the editor's own `• ` and `1. ` markers.
    private static func normalizeListMarkers(_ source: AttributedString) -> (AttributedString, Bool) {
        var lines: [AttributedString] = []
        var hadList = false
        var start = source.startIndex
        while start <= source.endIndex {
            var end = start
            while end < source.endIndex, source.characters[end] != "\n" { end = source.characters.index(after: end) }
            var line = AttributedString(source[start..<end])
            let text = String(line.characters)
            let lead = text.prefix { $0 == "\t" || $0 == " " }.count
            let rest = text.dropFirst(lead)
            if let tab = rest.firstIndex(of: "\t"), rest.distance(from: rest.startIndex, to: tab) <= 4 {
                let mark = rest[rest.startIndex..<tab]
                let ordered = mark.dropLast().allSatisfy(\.isNumber) && mark.hasSuffix(".") && mark.count > 1
                if mark == "•" || mark == "◦" || mark == "▪" || mark == "-" || ordered {
                    let cut = line.characters.index(line.startIndex, offsetBy: lead + mark.count + 1)
                    line.removeSubrange(line.startIndex..<cut)
                    var marker = AttributedString(ordered ? "\(mark) " : "• ")
                    marker.font = DocText.bodyFont
                    line = marker + line
                    hadList = true
                }
            }
            lines.append(line)
            if end >= source.endIndex { break }
            start = source.characters.index(after: end)
        }
        var joined = AttributedString()
        for (i, line) in lines.enumerated() {
            if i > 0 { var nl = AttributedString("\n"); nl.font = DocText.bodyFont; joined += nl }
            joined += line
        }
        return (joined, hadList)
    }
}

/// Compact chip shown right after a paste offering the other styles that would come out differently.
struct PasteChoiceChip: View {
    let style: PasteStyle
    let styles: [PasteStyle]
    let pick: (PasteStyle) -> Void
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Text("Pasted \(style.words)").foregroundStyle(Theme.muted)
            ForEach(styles.filter { $0 != style }) { other in
                Button(other.label) { pick(other) }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
            Button(action: dismiss) {
                Image(systemName: "xmark").font(.caption2).foregroundStyle(Theme.muted)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .font(.caption)
        .padding(.vertical, 2)
    }
}
