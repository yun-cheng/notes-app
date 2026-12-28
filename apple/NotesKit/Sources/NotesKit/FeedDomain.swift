import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

// MARK: - PTT ANSI Text Styles (`src/domain/pttStyle.ts`)

public struct PttStyleAttrs: Codable, Sendable, Hashable {
    public var fg: String?
    public var bg: String?
    public var hl: Bool?

    public init(fg: String? = nil, bg: String? = nil, hl: Bool? = nil) {
        self.fg = fg
        self.bg = bg
        self.hl = hl
    }

    public static let validFg: Set<String> = ["f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7"]
    public static let validBg: Set<String> = ["b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7"]

    public static func sanitize(fg: String?, bg: String?, hl: Bool?) -> PttStyleAttrs? {
        var cleanFg = fg.flatMap { validFg.contains($0) ? $0 : nil }
        let cleanBg = bg.flatMap { validBg.contains($0) ? $0 : nil }
        let cleanHl: Bool? = hl == true ? true : nil
        // Drop default white foreground unless explicitly over a dark ANSI background (b0..b6).
        if cleanFg == "f7", cleanBg == nil || cleanBg == "b7" {
            cleanFg = nil
        }
        guard cleanFg != nil || cleanBg != nil || cleanHl != nil else { return nil }
        return PttStyleAttrs(fg: cleanFg, bg: cleanBg, hl: cleanHl)
    }

    public init?(mark: JSONValue) {
        guard let obj = mark.objectValue,
              obj["type"]?.stringValue == "pttStyle",
              let attrs = obj["attrs"]?.objectValue else {
            return nil
        }
        guard let sanitized = Self.sanitize(
            fg: attrs["fg"]?.stringValue,
            bg: attrs["bg"]?.stringValue,
            hl: attrs["hl"]?.boolValue
        ) else {
            return nil
        }
        self = sanitized
    }

    public var jsonMark: JSONValue {
        var attrs: [String: JSONValue] = [:]
        if let fg { attrs["fg"] = .string(fg) }
        if let bg { attrs["bg"] = .string(bg) }
        if hl == true { attrs["hl"] = .bool(true) }
        return .object(["type": .string("pttStyle"), "attrs": .object(attrs)])
    }

    public var dataToken: String {
        [fg, bg, hl == true ? "hl" : nil].compactMap { $0 }.joined(separator: " ")
    }
}

public struct PttStyledRun: Sendable, Hashable {
    public let text: String
    public let style: PttStyleAttrs?

    public init(text: String, style: PttStyleAttrs? = nil) {
        self.text = text
        self.style = style
    }
}

public enum PttStyle {
    public static func parseRawSpanClasses(_ raw: String) -> PttStyleAttrs {
        var fg: String?
        var bg: String?
        var hl: Bool?
        for token in raw.split(whereSeparator: { $0.isWhitespace }) {
            var s = String(token).lowercased()
            if s.hasPrefix("ptt-") { s = String(s.dropFirst(4)) }
            if PttStyleAttrs.validFg.contains(s) {
                fg = s
            } else if PttStyleAttrs.validBg.contains(s) {
                bg = s
            } else if s == "hl" {
                hl = true
            }
        }
        return PttStyleAttrs(fg: fg, bg: bg, hl: hl)
    }

    public static func merge(parent: PttStyleAttrs?, child: PttStyleAttrs) -> PttStyleAttrs? {
        let fg = child.fg ?? parent?.fg
        let bg = child.bg ?? parent?.bg
        let hl: Bool? = (child.hl == true || parent?.hl == true) ? true : nil
        return PttStyleAttrs.sanitize(fg: fg, bg: bg, hl: hl)
    }

    /// Parses raw PTT BBS ANSI SGR text into lines of styled runs (`0, 1, 22, 30..39, 40..49, 90..97, 100..107`).
    public static func parseAnsiText(_ raw: String) -> [[PttStyledRun]] {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        // Strip non-SGR CSI sequences and trailing incomplete ESC.
        let stripped = stripNonSgrAnsi(normalized)
        var lines: [[PttStyledRun]] = [[]]
        var fg: String?
        var bg: String?
        var hl: Bool?

        func appendText(_ chunk: String) {
            guard !chunk.isEmpty else { return }
            let style = PttStyleAttrs.sanitize(fg: fg, bg: bg, hl: hl)
            let parts = chunk.split(separator: "\n", omittingEmptySubsequences: false)
            for (idx, part) in parts.enumerated() {
                if idx > 0 { lines.append([]) }
                guard !part.isEmpty else { continue }
                let str = String(part)
                if let last = lines[lines.count - 1].last, last.style == style {
                    lines[lines.count - 1][lines[lines.count - 1].count - 1] = PttStyledRun(text: last.text + str, style: style)
                } else {
                    lines[lines.count - 1].append(PttStyledRun(text: str, style: style))
                }
            }
        }

        let ns = stripped as NSString
        var cursor = 0
        let matches = sgrRe.matches(in: stripped, range: NSRange(location: 0, length: ns.length))
        for m in matches {
            let loc = m.range.location
            if loc > cursor {
                appendText(ns.substring(with: NSRange(location: cursor, length: loc - cursor)))
            }
            let paramStr = ns.substring(with: m.range(at: 1))
            let codes: [Int] = paramStr.isEmpty
                ? [0]
                : paramStr.split(separator: ";", omittingEmptySubsequences: false).map { Int($0) ?? 0 }
            var i = 0
            while i < codes.count {
                let code = codes[i]
                switch code {
                case 0:
                    fg = nil; bg = nil; hl = nil
                case 1:
                    hl = true
                case 22:
                    hl = nil
                case 30...37:
                    fg = "f\(code - 30)"
                case 38, 48:
                    if i + 1 < codes.count {
                        let mode = codes[i + 1]
                        if mode == 5 { i += 2 }
                        else if mode == 2 { i += 4 }
                    }
                case 39:
                    fg = nil
                case 40...47:
                    bg = "b\(code - 40)"
                case 49:
                    bg = nil
                case 90...97:
                    fg = "f\(code - 90)"
                    hl = true
                case 100...107:
                    bg = "b\(code - 100)"
                default:
                    break
                }
                i += 1
            }
            cursor = m.range.location + m.range.length
        }
        if cursor < ns.length {
            appendText(ns.substring(from: cursor))
        }
        return lines
    }

    private static let sgrRe = try! NSRegularExpression(pattern: "\\u001B\\[([0-9;]*)m")
    private static let nonSgrRe = try! NSRegularExpression(pattern: "\\u001B\\[[0-9;?]*[A-Za-ln-z]")
    private static let incompleteEscRe = try! NSRegularExpression(pattern: "\\u001B(?:\\[[0-9;?]*)?$")

    private static func stripNonSgrAnsi(_ text: String) -> String {
        let s1 = nonSgrRe.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "")
        return incompleteEscRe.stringByReplacingMatches(in: s1, range: NSRange(s1.startIndex..., in: s1), withTemplate: "")
    }
}

// MARK: - PTT 80-Col Reflow (`src/domain/pttReflow.ts`)

public enum PttReflow {
    private static let trailingUrlRe = try! NSRegularExpression(pattern: "https?://\\S+$", options: [.caseInsensitive])
    private static let leadingUrlRe = try! NSRegularExpression(pattern: "^https?://", options: [.caseInsensitive])
    private static let metaDividerRe = try! NSRegularExpression(
        pattern: "^(?:※\\s*|Sent from |(?:--|([-=─═*_~～])\\1{2,})\\s*$|(?:作者|看板|標題|時間)\\s*[:：])",
        options: [.caseInsensitive]
    )
    private static let indentRe = try! NSRegularExpression(pattern: "^(?:\\u3000|[ ]{2,}|\\t)")
    private static let nextListRe = try! NSRegularExpression(
        pattern: "^(?:\\d{1,3}(?:\\.(?!\\d)\\s*|[、)）]\\s*)|[（(]\\d{1,3}[）)]\\s*|[①-⑳]\\s*|[一二三四五六七八九十]+[、.．]\\s*|[-*+]\\s+|[•・·●◆■□★☆◎▲▼▶※→⇒>]\\s*|:(?:\\s|$))"
    )
    private static let nextLabelRe = try! NSRegularExpression(
        pattern: "^(?:(?:Q|A)\\d*|PS|P\\.S\\.|備註|補充|更新|原文|來源|連結|心得|結論|總結|重點|附註|註|媒體來源|記者署名|完整新聞標題|完整新聞內文|完整新聞連結)\\s*[:：]",
        options: [.caseInsensitive]
    )
    private static let sectionBracketStartRe = try! NSRegularExpression(pattern: "^【[^】]{1,24}】")
    private static let sectionBracketFullRe = try! NSRegularExpression(pattern: "^【[^】]{1,24}】$")
    private static let shortKvRe = try! NSRegularExpression(pattern: "^(?:([^\\s:：]{1,10})：|([^\\s:：]{1,14}):(?:\\s|$))")
    private static let boxDrawingRe = try! NSRegularExpression(pattern: "[\\u2500-\\u259f◢◣◤◥]")
    private static let tabularRe = try! NSRegularExpression(pattern: "(?:\\S(?:[ ]{3,}|\\t|\\u3000{2,})\\S|\\|[^|\\n]+\\|)")
    private static let sentenceEndRe = try! NSRegularExpression(pattern: "[。！？!?…][」』）】》\"']?$")
    private static let contPunctRe = try! NSRegularExpression(pattern: "[，、；,]$")
    private static let asciiTokenRe = try! NSRegularExpression(pattern: "^[A-Za-z0-9_./+-]+")
    private static let prevAsciiJoinRe = try! NSRegularExpression(pattern: "[A-Za-z0-9,.;:)\\]]$")
    private static let nextAsciiJoinRe = try! NSRegularExpression(pattern: "^[A-Za-z0-9(\\[]")
    private static let trailingWsRe = try! NSRegularExpression(pattern: "[ \\t]+$")
    private static let asciiEndRe = try! NSRegularExpression(pattern: "[A-Za-z0-9]$")
    private static let asciiStartRe = try! NSRegularExpression(pattern: "^[A-Za-z0-9]")
    private static let nonAsciiEndRe = try! NSRegularExpression(pattern: "[^\\x00-\\x7f]$")
    private static let nonAsciiStartRe = try! NSRegularExpression(pattern: "^[^\\x00-\\x7f]")

    private static func matches(_ re: NSRegularExpression, _ s: String) -> Bool {
        re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    public static func displayWidth(_ text: String) -> Int {
        var cols = 0
        for scalar in text.unicodeScalars {
            cols += scalar.value > 0x7F ? 2 : 1
        }
        return cols
    }

    public static func firstTokenDisplayWidth(_ raw: String) -> Int {
        let s = trimLeadingSpaces(raw)
        guard !s.isEmpty else { return 0 }
        if let m = asciiTokenRe.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)),
           let r = Range(m.range, in: s) {
            return min(36, s[r].count)
        }
        let chars = Array(s)
        var w = displayWidth(String(chars[0]))
        if chars.count > 1, "，。、！？；：）」』】》".contains(chars[1]) {
            w += displayWidth(String(chars[1]))
        }
        return w
    }

    public static func isShortKeyValuePrefix(_ trimmed: String) -> Bool {
        guard let m = shortKvRe.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) else {
            return false
        }
        let key: String
        if m.range(at: 1).location != NSNotFound, let r = Range(m.range(at: 1), in: trimmed) {
            key = String(trimmed[r])
        } else if m.range(at: 2).location != NSNotFound, let r = Range(m.range(at: 2), in: trimmed) {
            key = String(trimmed[r])
        } else {
            return false
        }
        let lower = key.lowercased()
        if lower == "http" || lower == "https" { return false }
        return displayWidth(key) <= 18
    }

    public static func isStructuredBlock(_ plainLines: [String], multiBgLineCount: Int = 0) -> Bool {
        guard plainLines.count >= 2 else { return false }
        if multiBgLineCount >= 2 { return true }
        if plainLines.contains(where: { matches(boxDrawingRe, $0) }) { return true }
        let tabularCount = plainLines.filter { matches(tabularRe, $0) }.count
        return tabularCount >= 2
    }

    public static func computeParagraphWrapCol(_ plainLines: [String]) -> Int {
        guard plainLines.count >= 2 else { return 0 }
        var maxCols = 0
        for line in plainLines.dropLast() {
            maxCols = max(maxCols, displayWidth(trimTrailingSpaces(line)))
        }
        return maxCols
    }

    public static func shouldJoinLines(prevRaw: String, nextRaw: String, paraWrapCol: Int, inQuote: Bool = false) -> Bool {
        let prev = trimTrailingSpaces(prevRaw)
        let next = trimLeadingSpaces(nextRaw)
        guard !prev.isEmpty, !next.isEmpty else { return false }

        if matches(trailingUrlRe, prev) || matches(leadingUrlRe, next) { return false }
        let prevTrim = trimLeadingSpaces(prev)
        if matches(metaDividerRe, prevTrim) || matches(metaDividerRe, next) { return false }
        if matches(indentRe, nextRaw) { return false }

        if matches(nextListRe, next) || matches(nextLabelRe, next) || isShortKeyValuePrefix(next) || matches(sectionBracketStartRe, next) {
            return false
        }
        if prev.hasSuffix(":") || prev.hasSuffix("：") { return false }

        let prevCols = displayWidth(prev)
        if matches(sectionBracketFullRe, prevTrim) || (prevCols < 52 && isShortKeyValuePrefix(prevTrim)) {
            return false
        }

        let baseMin = inQuote ? 48 : 52
        let sentenceEndMin = inQuote ? 58 : 62
        let wrapTarget = inQuote ? 64 : 68

        if matches(sentenceEndRe, prev) {
            return prevCols >= sentenceEndMin || (paraWrapCol >= sentenceEndMin && prevCols >= paraWrapCol - 6 && prevCols >= 52)
        }
        if matches(contPunctRe, prev) {
            return prevCols >= 32
        }
        if prevCols >= baseMin { return true }
        if prevCols >= 38 && prevCols + 1 + firstTokenDisplayWidth(next) >= wrapTarget { return true }
        if paraWrapCol >= 54 && prevCols >= max(40, paraWrapCol - 10) { return true }
        return false
    }

    public static func joinSeparator(prevRaw: String, nextRaw: String) -> String {
        let prev = trimTrailingSpaces(prevRaw)
        let next = trimLeadingSpaces(nextRaw)
        if matches(prevAsciiJoinRe, prev) && matches(nextAsciiJoinRe, next) { return " " }
        if matches(trailingWsRe, prevRaw) {
            if (matches(asciiEndRe, prev) && matches(nonAsciiStartRe, next)) ||
                (matches(nonAsciiEndRe, prev) && matches(asciiStartRe, next)) {
                return " "
            }
        }
        return ""
    }

    /// Unwraps legacy 80-column PTT BBS hard line breaks inside a TipTap JSON doc while preserving structured blocks,
    /// `codeBlock`s, URLs, lists, and image lines.
    public static func reflowDoc(_ doc: JSONValue, isImageUrl: (String) -> Bool = { FeedDisplay.resolveInlineImageUrl($0) != nil }) -> JSONValue {
        reflowNode(doc, inQuote: false, isImageUrl: isImageUrl)
    }

    private static func reflowNode(_ node: JSONValue, inQuote: Bool, isImageUrl: (String) -> Bool) -> JSONValue {
        guard var obj = node.objectValue, let type = obj["type"]?.stringValue else { return node }
        if type == "codeBlock" { return node }
        guard let children = obj["content"]?.arrayValue, !children.isEmpty else { return node }

        if type == "paragraph" {
            let lines = splitInlineIntoLines(children)
            guard lines.count >= 2 else { return node }
            let reflowed = reflowInlineLines(lines, inQuote: inQuote, isImageUrl: isImageUrl)
            guard reflowed.count != lines.count else { return node }
            var flat: [JSONValue] = []
            for (idx, line) in reflowed.enumerated() {
                if idx > 0 { flat.append(.object(["type": .string("hardBreak")])) }
                flat.append(contentsOf: line)
            }
            obj["content"] = .array(flat)
            return .object(obj)
        }

        let nextInQuote = inQuote || type == "blockquote"
        var changed = false
        let mapped = children.map { child -> JSONValue in
            let next = reflowNode(child, inQuote: nextInQuote, isImageUrl: isImageUrl)
            if next != child { changed = true }
            return next
        }
        if !changed { return node }
        obj["content"] = .array(mapped)
        return .object(obj)
    }

    public static func splitInlineIntoLines(_ nodes: [JSONValue]) -> [[JSONValue]] {
        var lines: [[JSONValue]] = [[]]
        for node in nodes {
            guard let obj = node.objectValue else { continue }
            let type = obj["type"]?.stringValue
            if type == "hardBreak" {
                lines.append([])
                continue
            }
            if type == "text", let text = obj["text"]?.stringValue, text.contains("\n") || text.contains("\r") {
                let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
                let parts = normalized.split(separator: "\n", omittingEmptySubsequences: false)
                for (i, part) in parts.enumerated() {
                    if i > 0 { lines.append([]) }
                    guard !part.isEmpty else { continue }
                    var copy = obj
                    copy["text"] = .string(String(part))
                    lines[lines.count - 1].append(.object(copy))
                }
                continue
            }
            lines[lines.count - 1].append(node)
        }
        return lines
    }

    private static func linePlainText(_ line: [JSONValue]) -> String {
        line.compactMap { $0.objectValue?["text"]?.stringValue }.joined()
    }

    private static func lineHasMultiBg(_ line: [JSONValue]) -> Bool {
        var bgs = Set<String>()
        for node in line {
            guard let obj = node.objectValue,
                  obj["type"]?.stringValue == "text",
                  let marks = obj["marks"]?.arrayValue else { continue }
            for m in marks {
                if let style = PttStyleAttrs(mark: m), let bg = style.bg {
                    let text = obj["text"]?.stringValue ?? ""
                    if !text.isEmpty && text.trimmingCharacters(in: .whitespaces).isEmpty {
                        return true
                    }
                    bgs.insert(bg)
                    if bgs.count >= 2 { return true }
                }
            }
        }
        return false
    }

    private static func lineContainsImage(_ line: [JSONValue], isImageUrl: (String) -> Bool) -> Bool {
        for node in line {
            guard let obj = node.objectValue else { continue }
            let type = obj["type"]?.stringValue
            if type == "image" || type == "photo" { return true }
            if type == "text" {
                if let marks = obj["marks"]?.arrayValue {
                    for m in marks {
                        if m.objectValue?["type"]?.stringValue == "link",
                           let href = m.objectValue?["attrs"]?.objectValue?["href"]?.stringValue,
                           isImageUrl(href) {
                            return true
                        }
                    }
                }
                if let text = obj["text"]?.stringValue, text.contains("http") {
                    for url in FeedDisplay.extractBareUrls(text) where isImageUrl(url) {
                        return true
                    }
                }
            }
        }
        return false
    }

    private static func lineEdgeBg(_ line: [JSONValue], trailing: Bool) -> String? {
        let node = trailing ? line.last : line.first
        guard let marks = node?.objectValue?["marks"]?.arrayValue else { return nil }
        for m in marks {
            if let style = PttStyleAttrs(mark: m), let bg = style.bg {
                return bg
            }
        }
        return nil
    }

    private static func reflowInlineLines(_ lines: [[JSONValue]], inQuote: Bool, isImageUrl: (String) -> Bool) -> [[JSONValue]] {
        let plainLines = lines.map(linePlainText)
        let multiBgCount = lines.filter(lineHasMultiBg).count
        if isStructuredBlock(plainLines, multiBgLineCount: multiBgCount) {
            return lines
        }
        let wrapCol = computeParagraphWrapCol(plainLines)
        var out: [[JSONValue]] = [lines[0]]
        var prevPlain = plainLines[0]
        var prevHasImage = lineContainsImage(lines[0], isImageUrl: isImageUrl)

        for i in 1..<lines.count {
            let curLine = lines[i]
            let curPlain = plainLines[i]
            let curHasImage = lineContainsImage(curLine, isImageUrl: isImageUrl)
            if !prevHasImage && !curHasImage && shouldJoinLines(prevRaw: prevPlain, nextRaw: curPlain, paraWrapCol: wrapCol, inQuote: inQuote) {
                let sep = joinSeparator(prevRaw: prevPlain, nextRaw: curPlain)
                out[out.count - 1] = trimLineTrailingSpaces(out[out.count - 1])
                if !sep.isEmpty {
                    let prevBg = lineEdgeBg(out[out.count - 1], trailing: true)
                    let nextBg = lineEdgeBg(curLine, trailing: false)
                    var spaceObj: [String: JSONValue] = ["type": .string("text"), "text": .string(sep)]
                    if let bg = prevBg, bg == nextBg {
                        spaceObj["marks"] = .array([PttStyleAttrs(bg: bg).jsonMark])
                    }
                    out[out.count - 1].append(.object(spaceObj))
                }
                out[out.count - 1].append(contentsOf: trimLineLeadingSpaces(curLine))
            } else {
                out.append(curLine)
            }
            // Advance against the previous raw line (not the growing joined paragraph) so short lines keep their breaks
            // and reflow stays O(n) on long PTT posts.
            prevPlain = curPlain
            prevHasImage = curHasImage
        }
        return out
    }

    private static func trimLineTrailingSpaces(_ line: [JSONValue]) -> [JSONValue] {
        var copy = line
        while var last = copy.last?.objectValue,
              last["type"]?.stringValue == "text",
              let text = last["text"]?.stringValue {
            let trimmed = trimTrailingSpaces(text)
            if trimmed == text { break }
            if trimmed.isEmpty {
                copy.removeLast()
            } else {
                last["text"] = .string(trimmed)
                copy[copy.count - 1] = .object(last)
                break
            }
        }
        return copy
    }

    private static func trimLineLeadingSpaces(_ line: [JSONValue]) -> [JSONValue] {
        var copy = line
        while var first = copy.first?.objectValue,
              first["type"]?.stringValue == "text",
              let text = first["text"]?.stringValue {
            let trimmed = trimLeadingSpaces(text)
            if trimmed == text { break }
            if trimmed.isEmpty {
                copy.removeFirst()
            } else {
                first["text"] = .string(trimmed)
                copy[0] = .object(first)
                break
            }
        }
        return copy
    }

    private static func trimLeadingSpaces(_ s: String) -> String {
        var idx = s.startIndex
        while idx < s.endIndex && (s[idx] == " " || s[idx] == "\t") { idx = s.index(after: idx) }
        return String(s[idx...])
    }

    private static func trimTrailingSpaces(_ s: String) -> String {
        var end = s.endIndex
        while end > s.startIndex {
            let prev = s.index(before: end)
            if s[prev] == " " || s[prev] == "\t" { end = prev } else { break }
        }
        return String(s[..<end])
    }
}

// MARK: - Dcard Domain (`src/domain/dcardParser.ts`)

public struct DcardForumPreset: Sendable, Hashable, Identifiable {
    public let alias: String
    public let name: String
    public var id: String { alias }

    public init(alias: String, name: String) {
        self.alias = alias
        self.name = name
    }
}

public struct DcardImpressionsDisplay: Sendable, Equatable {
    public let compact: String
    public let full: String
    public let isViral: Bool
    public let count: Int
}

public enum DcardCommentSortMode: String, CaseIterable, Sendable {
    case dcard
    case oldest
    case newest
    case likes

    public var label: String {
        switch self {
        case .dcard: "Dcard default"
        case .oldest: "Oldest (B1…)"
        case .newest: "Newest"
        case .likes: "Most liked"
        }
    }
}

public enum DcardCommentFilterMode: String, CaseIterable, Sendable {
    case all
    case popular
    case host

    public var label: String {
        switch self {
        case .all: "All"
        case .popular: "Popular"
        case .host: "OP only"
        }
    }
}

public enum DcardCommentSectionKind: String, Sendable, Equatable {
    case pinned
    case popular
    case all

    public var label: String {
        switch self {
        case .pinned: "Pinned by OP"
        case .popular: "Popular comments"
        case .all: "All comments"
        }
    }
}

public struct OrderedDcardCommentSection: Sendable, Equatable {
    public let kind: DcardCommentSectionKind
    public let comments: [DcardComment]

    public init(kind: DcardCommentSectionKind, comments: [DcardComment]) {
        self.kind = kind
        self.comments = comments
    }
}

public enum DcardFeeds {
    public static let maxBoards = 8
    public static let maxTopics = 8
    public static let maxQuotedPosts = 3

    public static let forumPresets: [DcardForumPreset] = [
        DcardForumPreset(alias: "trending", name: "熱門"),
        DcardForumPreset(alias: "tech_job", name: "科技業"),
        DcardForumPreset(alias: "softwareengineer", name: "軟體工程師"),
        DcardForumPreset(alias: "stock", name: "股票"),
        DcardForumPreset(alias: "money", name: "理財"),
        DcardForumPreset(alias: "job", name: "工作"),
        DcardForumPreset(alias: "house", name: "購屋"),
        DcardForumPreset(alias: "3c", name: "3C"),
        DcardForumPreset(alias: "apple", name: "Apple"),
        DcardForumPreset(alias: "relationship", name: "感情"),
        DcardForumPreset(alias: "mood", name: "心情"),
        DcardForumPreset(alias: "talk", name: "閒聊"),
        DcardForumPreset(alias: "funny", name: "有趣"),
        DcardForumPreset(alias: "food", name: "美食"),
        DcardForumPreset(alias: "travel", name: "旅遊"),
        DcardForumPreset(alias: "acg", name: "動漫"),
    ]

    private static let forumNameByAlias: [String: String] = Dictionary(uniqueKeysWithValues: forumPresets.map { ($0.alias, $0.name) })
    private static let forumAliasByName: [String: String] = Dictionary(uniqueKeysWithValues: forumPresets.map { ($0.name.lowercased(), $0.alias) })
    private static let dcardHosts: Set<String> = ["dcard.tw", "www.dcard.tw", "m.dcard.tw"]
    private static let forumAliasRe = try! NSRegularExpression(pattern: "^[a-z0-9][a-z0-9_-]{0,47}$")
    private static let personaHandleRe = try! NSRegularExpression(pattern: "^@[a-z0-9_.-]{1,50}$", options: [.caseInsensitive])
    private static let impressionsRe = try! NSRegularExpression(pattern: "(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:[.,]\\d+)?)\\s*([kKmM萬億])?(\\+)?")
    private static let impressionsSuffixRe = try! NSRegularExpression(pattern: "(?:次(?:曝光|瀏覽|觀看|閱讀)|\\s*(?:views?|impressions?))\\s*$", options: [.caseInsensitive])
    private static let rssHubForumRe = try! NSRegularExpression(pattern: "/dcard/(?:forum/)?([a-z0-9_]{1,40})(?:/|$)", options: [.caseInsensitive])
    private static let dcardTitlePrefixRe = try! NSRegularExpression(pattern: "^dcard(?:\\s+|$)", options: [.caseInsensitive])
    private static let nonForumRssHubSegments: Set<String> = ["section", "topics", "popular", "latest", "all", "posts"]
    private static let nonForumTitleWords: Set<String> = ["dcard", "rsshub", "rss", "feed", "bridge", "browser", "push", "popular", "latest"]

    /// Extracts a Dcard forum alias from an RSSHub Dcard URL (e.g. `/dcard/forum/tech_job/popular`) or feed title (`Dcard 科技業`).
    public static func parseRssHubForum(url rawUrl: String? = nil, title: String? = nil) -> String? {
        if let rawUrl = rawUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !rawUrl.isEmpty,
           let parsed = URL(string: rawUrl) {
            let path = parsed.path()
            if let m = rssHubForumRe.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)),
               let r = Range(m.range(at: 1), in: path) {
                let candidate = String(path[r]).lowercased()
                if !nonForumRssHubSegments.contains(candidate), let norm = normalizeForumAlias(candidate) {
                    return norm
                }
            }
        }
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            let stripped = dcardTitlePrefixRe
                .stringByReplacingMatches(in: title, range: NSRange(title.startIndex..., in: title), withTemplate: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !stripped.isEmpty {
                let low = stripped.lowercased()
                if let alias = forumAliasByName[low] { return alias }
                if forumNameByAlias[low] != nil { return low }
                if !nonForumTitleWords.contains(low),
                   let norm = normalizeForumAlias(stripped),
                   !nonForumTitleWords.contains(norm) {
                    return norm
                }
            }
        }
        return nil
    }

    public static func forumDisplayName(alias: String?, explicitName: String? = nil) -> String {
        if let explicit = explicitName?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
            return explicit
        }
        guard let alias = alias?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !alias.isEmpty else {
            return "Dcard"
        }
        return forumNameByAlias[alias] ?? alias
    }

    private static let stickerPathRe = try! NSRegularExpression(pattern: "/stickers?/", options: [.caseInsensitive])

    /// True when `raw` points to a Dcard sticker asset (`sticker-assets.dcard.tw` or `*.dcard.tw/stickers/...`).
    public static func isStickerURL(_ raw: String?) -> Bool {
        guard let raw else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let rawHost = url.host() else {
            return false
        }
        var host = rawHost.lowercased()
        while host.hasSuffix(".") { host.removeLast() }
        if host == "sticker-assets.dcard.tw" { return true }
        if host == "dcard.tw" || host.hasSuffix(".dcard.tw") {
            let path = url.path()
            return stickerPathRe.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)) != nil
        }
        return false
    }

    public static func forumURL(_ alias: String) -> String {
        let norm = normalizeForumAlias(alias) ?? "trending"
        return norm == "trending" ? "https://www.dcard.tw/f" : "https://www.dcard.tw/f/\(norm)"
    }

    public static func normalizeForumAlias(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let mapped = forumAliasByName[trimmed.lowercased()] { return mapped }

        var bare = trimmed.lowercased()
        if bare.hasPrefix("/f/") { bare = String(bare.dropFirst(3)) }
        else if bare.hasPrefix("f/") { bare = String(bare.dropFirst(2)) }
        if bare.hasSuffix("/") { bare = String(bare.dropLast()) }
        if bare == "f" { return "trending" }
        if forumAliasRe.firstMatch(in: bare, range: NSRange(bare.startIndex..., in: bare)) != nil {
            return bare
        }

        let lower = trimmed.lowercased()
        let withScheme = (lower.hasPrefix("http://") || lower.hasPrefix("https://")) ? trimmed : "https://\(trimmed)"
        guard let url = URL(string: withScheme),
              url.user == nil, url.password == nil,
              let host = url.host()?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")),
              dcardHosts.contains(host) else {
            return nil
        }
        let comps = url.path().split(separator: "/").map { String($0).lowercased() }
        if comps.count == 1 && comps[0] == "f" { return "trending" }
        if comps.count >= 2 && comps[0] == "f",
           forumAliasRe.firstMatch(in: comps[1], range: NSRange(comps[1].startIndex..., in: comps[1])) != nil {
            return comps[1]
        }
        return nil
    }

    public static func normalizeBoardList(_ raw: [String]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for item in raw {
            guard let alias = normalizeForumAlias(item), seen.insert(alias).inserted else { continue }
            out.append(alias)
            if out.count >= maxBoards { break }
        }
        return out
    }

    public static func isDirectDcardHost(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let lower = trimmed.lowercased()
        let withScheme = (lower.hasPrefix("http://") || lower.hasPrefix("https://")) ? trimmed : "https://\(trimmed)"
        guard let url = URL(string: withScheme),
              let host = url.host()?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")) else {
            return false
        }
        return dcardHosts.contains(host)
    }

    public static func parsePostURL(_ raw: String?) -> (forum: String?, postId: String, canonicalUrl: String)? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              url.user == nil, url.password == nil,
              let host = url.host()?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")),
              dcardHosts.contains(host) else {
            return nil
        }
        let comps = url.path().split(separator: "/").map(String.init)
        // The title may follow the number: `/p/250000999-some-title`.
        func postId(_ part: String) -> String? {
            let id = String(part.prefix { $0 != "-" })
            return isDcardPostId(id) ? id : nil
        }
        if comps.count >= 4, comps[0].lowercased() == "f", comps[2].lowercased() == "p", let id = postId(comps[3]) {
            let forum = comps[1].lowercased()
            return (forum, id, "https://www.dcard.tw/f/\(forum)/p/\(id)")
        }
        if comps.count >= 2, comps[0].lowercased() == "p", let id = postId(comps[1]) {
            return (nil, id, "https://www.dcard.tw/p/\(id)")
        }
        return nil
    }

    private static func isDcardPostId(_ s: String) -> Bool {
        (6...15).contains(s.count) && s.unicodeScalars.allSatisfy { $0.value >= 0x30 && $0.value <= 0x39 }
    }

    public static func sanitizeAvatarURL(_ raw: String?) -> URL? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 1024,
              let url = URL(string: trimmed),
              url.scheme?.lowercased() == "https",
              url.user == nil, url.password == nil,
              (url.port == nil || url.port == 443),
              let host = url.host(),
              FeedDisplay.isPublicHost(host),
              !url.path().lowercased().hasSuffix(".svg") else {
            return nil
        }
        return url
    }

    public static func formatCountLabel(_ count: Int?) -> String {
        guard let count, count > 0 else { return "" }
        if count >= 10_000 {
            return "\(formatOneDecimalStripZero(Double(count) / 10_000.0))萬"
        }
        if count >= 1_000 {
            return "\(formatOneDecimalStripZero(Double(count) / 1_000.0))k"
        }
        return "\(count)"
    }

    private static func formatOneDecimalStripZero(_ value: Double) -> String {
        let s = String(format: "%.1f", value)
        return s.hasSuffix(".0") ? String(s.dropLast(2)) : s
    }

    public static func likeTone(_ likes: Int?) -> PttPushTone {
        guard let likes, likes > 0 else { return .neutral }
        if likes >= 500 { return .boom }
        if likes >= 100 { return .hot }
        return .warm
    }

    public static func parseImpressions(_ raw: String?) -> Int? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let m = impressionsRe.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
              let numRange = Range(m.range(at: 1), in: trimmed) else {
            return nil
        }
        let numStr = String(trimmed[numRange]).replacingOccurrences(of: ",", with: "")
        guard let base = Double(numStr), base.isFinite, base > 0 else { return nil }
        let unit: String
        if m.range(at: 2).location != NSNotFound, let ur = Range(m.range(at: 2), in: trimmed) {
            unit = String(trimmed[ur])
        } else {
            unit = ""
        }
        let mult: Double
        switch unit.lowercased() {
        case "萬": mult = 10_000
        case "億": mult = 100_000_000
        case "k": mult = 1_000
        case "m": mult = 1_000_000
        default: mult = 1
        }
        // Clamp in Double space before converting to Int so extreme untrusted strings never trap on Double -> Int.
        let scaled = round(base * mult)
        guard scaled.isFinite, scaled > 0 else { return nil }
        return Int(min(scaled, 1_000_000_000))
    }

    public static func formatImpressionsDisplay(count: Int?, rawLabel: String?) -> DcardImpressionsDisplay? {
        let numericCount = (count ?? 0) > 0 ? count : nil
        let cleanLabel = rawLabel?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let labelCount = parseImpressions(cleanLabel)
        let effectiveCount: Int?
        switch (numericCount, labelCount) {
        case let (a?, b?): effectiveCount = max(a, b)
        case let (a?, nil): effectiveCount = a
        case let (nil, b?): effectiveCount = b
        case (nil, nil): effectiveCount = nil
        }
        guard let effective = effectiveCount, effective > 0 else { return nil }
        let isViral = effective >= 1_000_000

        let canReuseLabel = cleanLabel != nil && (numericCount == nil || (labelCount != nil && labelCount! >= numericCount!))
        if canReuseLabel, let lbl = cleanLabel {
            let compact = impressionsSuffixRe
                .stringByReplacingMatches(in: lbl, range: NSRange(lbl.startIndex..., in: lbl), withTemplate: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let safeCompact = compact.isEmpty ? formatCountLabel(effective) : compact
            let full = lbl.contains("次曝光") ? lbl : "\(safeCompact)次曝光"
            return DcardImpressionsDisplay(compact: safeCompact, full: full, isViral: isViral, count: effective)
        }
        let compact = formatCountLabel(effective)
        return DcardImpressionsDisplay(compact: compact, full: "\(compact)次曝光", isViral: isViral, count: effective)
    }

    /// Only returns a stable identity for OP or verified `@persona` accounts.
    /// School/department/anonymous commenters return `nil` so distinct users are never conflated or blocked.
    public static func uniqueCommentAuthorKey(isHost: Bool?, authorKey: String?, author: String) -> String? {
        if isHost == true || authorKey == "op" { return "op" }
        if let key = authorKey?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           key.hasPrefix("persona:"), key.count > 8 {
            return key
        }
        let trimmed = author.trimmingCharacters(in: .whitespacesAndNewlines)
        if personaHandleRe.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) != nil {
            return "persona:\(trimmed.dropFirst().lowercased())"
        }
        return nil
    }

    /// Orders Dcard comments matching Web's exact deduplicated 3-section layout (OP-pinned -> Popular -> All B1..BN).
    public static func orderComments(
        _ comments: [DcardComment],
        sort: DcardCommentSortMode = .dcard,
        filter: DcardCommentFilterMode = .all
    ) -> [OrderedDcardCommentSection] {
        let filtered: [DcardComment]
        switch filter {
        case .all:
            filtered = comments
        case .popular:
            filtered = comments.filter { $0.isPopular == true || ($0.likeCount ?? 0) >= 5 }
        case .host:
            filtered = comments.filter { $0.isHost == true || $0.subComments.contains(where: { $0.isHost == true }) }
        }
        guard !filtered.isEmpty else { return [] }

        switch sort {
        case .oldest:
            return [OrderedDcardCommentSection(kind: .all, comments: filtered.sorted { $0.floor < $1.floor })]
        case .newest:
            return [OrderedDcardCommentSection(kind: .all, comments: filtered.sorted { $0.floor > $1.floor })]
        case .likes:
            let sorted = filtered.sorted {
                let la = $0.likeCount ?? 0, lb = $1.likeCount ?? 0
                return la != lb ? la > lb : $0.floor < $1.floor
            }
            return [OrderedDcardCommentSection(kind: .all, comments: sorted)]
        case .dcard:
            let pinned = filtered.filter { $0.isPinned == true }.sorted { $0.floor < $1.floor }
            let pinnedFloors = Set(pinned.map(\.floor))
            let nonPinned = filtered.filter { !pinnedFloors.contains($0.floor) }

            let explicitPopular = nonPinned.filter { $0.isPopular == true }
            let popularCandidates: [DcardComment]
            let popularCap: Int
            if !explicitPopular.isEmpty {
                popularCandidates = explicitPopular
                popularCap = 10
            } else if nonPinned.count >= 4 {
                popularCandidates = nonPinned.filter { ($0.likeCount ?? 0) >= 5 }
                popularCap = 3
            } else {
                popularCandidates = []
                popularCap = 0
            }
            let popular = Array(
                popularCandidates.sorted {
                    let la = $0.likeCount ?? 0, lb = $1.likeCount ?? 0
                    return la != lb ? la > lb : $0.floor < $1.floor
                }.prefix(popularCap)
            )
            let popularFloors = Set(popular.map(\.floor))
            let remaining = nonPinned.filter { !popularFloors.contains($0.floor) }.sorted { $0.floor < $1.floor }

            var sections: [OrderedDcardCommentSection] = []
            if !pinned.isEmpty { sections.append(OrderedDcardCommentSection(kind: .pinned, comments: pinned)) }
            if !popular.isEmpty { sections.append(OrderedDcardCommentSection(kind: .popular, comments: popular)) }
            if !remaining.isEmpty { sections.append(OrderedDcardCommentSection(kind: .all, comments: remaining)) }
            return sections
        }
    }
}

// MARK: - Short Media Links (`src/domain/shortMediaLink.ts`)

public struct ParsedShortMediaLink: Sendable, Hashable {
    public let host: String
    public let code: String
    public let canonicalUrl: String

    public init(host: String, code: String, canonicalUrl: String) {
        self.host = host
        self.code = code
        self.canonicalUrl = canonicalUrl
    }

    /// Canonical host + path without scheme (e.g. `drrop.cc/v/AbCd123`, `meee.com.tw/album/DemoAlb1`).
    public var displayPath: String {
        if canonicalUrl.hasPrefix("https://") { return String(canonicalUrl.dropFirst(8)) }
        if canonicalUrl.hasPrefix("http://") { return String(canonicalUrl.dropFirst(7)) }
        return "\(host)/\(code)"
    }
}

public enum ShortMediaLink {
    private static let trailingPunctRe = try! NSRegularExpression(pattern: "[.,;:!?)\\]｝}）】」』》\"'”’>…，。、；：！？]+$")
    private static let codeRe = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{3,40}$")
    private static let rasterExtRe = try! NSRegularExpression(pattern: "\\.(?:jpe?g|png|webp|gif|avif|bmp|heic|heif)$", options: [.caseInsensitive])
    private static let siteAssetPathRe = try! NSRegularExpression(
        pattern: "(?:^|/)(?:img|images?|static|assets|public|og|share|meta|logo|brand|default|preview|card|banner|cover|thumb|icons?|site|ui|_next|_nuxt)\\b",
        options: [.caseInsensitive]
    )
    private static let destructivePathRe = try! NSRegularExpression(
        pattern: "(?:^|[/\\\\])(?:(?:d|del|edit)(?:[/\\\\;.]|$)|(?:delete|remove|destroy|revoke|manage|admin|report|abuse|logout)(?:[/\\\\;._-]|$)|del[_-](?:file|item|link|media|post|img|image|video|url|token|key|id)\\b)",
        options: [.caseInsensitive]
    )
    private static let destructiveQueryRe = try! NSRegularExpression(
        pattern: "(?:^|[?&])(?:action|mode|op|cmd|do|act|method|task)=(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)\\b|(?:^|[?&])(?:delete|del|remove|destroy|revoke|manage)(?:$|&|=|[_-]?(?:token|key|id|code|hash|file|link|url)\\b)",
        options: [.caseInsensitive]
    )
    private static let destructiveQueryKeyRe = try! NSRegularExpression(
        pattern: "^(?:delete|del|remove|destroy|revoke|manage)(?:$|[_-]?(?:token|key|id|code|hash|file|link|url))$",
        options: [.caseInsensitive]
    )
    private static let destructiveActionKeyRe = try! NSRegularExpression(
        pattern: "^(?:action|mode|op|cmd|do|act|method|task)$",
        options: [.caseInsensitive]
    )
    private static let destructiveActionValRe = try! NSRegularExpression(
        pattern: "^(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)$",
        options: [.caseInsensitive]
    )
    private static let percentRunRe = try! NSRegularExpression(pattern: "(?:%[0-9A-Fa-f]{2})+")
    private static let asciiHexRe = try! NSRegularExpression(pattern: "%([0-9A-Fa-f]{2})")
    private static let meeeSubpathPrefixes: Set<String> = ["a", "v", "album", "s", "p"]
    // Intentionally excludes "d" (drrop.cc/d/<token> is a destructive delete endpoint).
    private static let drropSubpathPrefixes: Set<String> = ["v", "l", "f", "i", "p", "s", "a"]
    private static let reservedPaths: Set<String> = [
        "about", "abuse", "account", "admin", "api", "contact", "dashboard", "del", "delete",
        "destroy", "dmca", "edit", "faq", "help", "img", "index", "index.php",
        "login", "logout", "manage", "member", "policy", "privacy", "profile",
        "register", "remove", "report", "revoke", "robots.txt", "service",
        "settings", "signin", "signup", "terms", "tos", "upload", "video",
    ]
    private static let rootHosts: [String] = [
        "lurl.cc", "myppt.cc", "ppt.cc", "meee.com.tw", "duk.tw", "risu.io", "drrop.cc", "oktw.cc",
    ]
    private static let hostMap: [String: String] = [
        "lurl.cc": "lurl.cc",
        "www.lurl.cc": "lurl.cc",
        "myppt.cc": "myppt.cc",
        "www.myppt.cc": "myppt.cc",
        "ppt.cc": "ppt.cc",
        "www.ppt.cc": "ppt.cc",
        "meee.com.tw": "meee.com.tw",
        "www.meee.com.tw": "meee.com.tw",
        "duk.tw": "duk.tw",
        "www.duk.tw": "duk.tw",
        "risu.io": "risu.io",
        "www.risu.io": "risu.io",
        "drrop.cc": "drrop.cc",
        "www.drrop.cc": "drrop.cc",
        "oktw.cc": "oktw.cc",
        "www.oktw.cc": "oktw.cc",
    ]

    private static func normalizeHost(_ host: String) -> String {
        var h = host.lowercased()
        while h.hasSuffix(".") { h.removeLast() }
        return h
    }

    private static func isHostFamily(_ host: String) -> Bool {
        let h = normalizeHost(host)
        return rootHosts.contains { h == $0 || h.hasSuffix(".\($0)") }
    }

    /// Multi-pass percent-decoder with printable-ASCII fallback on malformed UTF-8 sequences,
    /// matching Web's `safeDecodePercent(raw, maxPasses = 3)` so `%2f`, `%5c`, and `%252f` are always caught.
    private static func safeDecodePercent(_ raw: String, maxPasses: Int = 3) -> String {
        var cur = raw
        for _ in 0..<maxPasses {
            guard cur.contains("%") else { break }
            let ns = cur as NSString
            let matches = percentRunRe.matches(in: cur, range: NSRange(location: 0, length: ns.length))
            guard !matches.isEmpty else { break }
            var next = ""
            var cursor = 0
            for m in matches {
                if m.range.location > cursor {
                    next += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
                }
                let run = ns.substring(with: m.range)
                if let decoded = run.removingPercentEncoding {
                    next += decoded
                } else {
                    // Fallback: decode printable ASCII bytes (`0x20...0x7E`) individually so malformed UTF-8 can't hide `%2f`/`%5c`.
                    let runNs = run as NSString
                    var sub = ""
                    var subCursor = 0
                    for hm in asciiHexRe.matches(in: run, range: NSRange(location: 0, length: runNs.length)) {
                        if hm.range.location > subCursor {
                            sub += runNs.substring(with: NSRange(location: subCursor, length: hm.range.location - subCursor))
                        }
                        let hex = runNs.substring(with: hm.range(at: 1))
                        if let byte = UInt8(hex, radix: 16), byte >= 0x20 && byte <= 0x7E {
                            sub.append(Character(UnicodeScalar(byte)))
                        } else {
                            sub += runNs.substring(with: hm.range)
                        }
                        subCursor = hm.range.location + hm.range.length
                    }
                    if subCursor < runNs.length { sub += runNs.substring(from: subCursor) }
                    next += sub
                }
                cursor = m.range.location + m.range.length
            }
            if cursor < ns.length { next += ns.substring(from: cursor) }
            if next == cur { break }
            cur = next
        }
        return cur
    }

    private static func matches(_ regex: NSRegularExpression, _ value: String) -> Bool {
        regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)) != nil
    }

    private static func checkSingleDestructiveCandidate(_ candidate: String) -> Bool {
        // Match WHATWG URL parsing for HTTP(S): raw `\` is a path delimiter (whereas `%5C` stays encoded until safeDecodePercent).
        let parseInput = candidate.contains("\\") ? candidate.replacingOccurrences(of: "\\", with: "/") : candidate
        guard let url = URL(string: parseInput),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let rawHost = url.host(),
              isHostFamily(rawHost) else {
            return false
        }
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)

        var pathCandidates: [String] = []
        if let rawPath = comps?.percentEncodedPath, !rawPath.isEmpty {
            pathCandidates.append(rawPath)
            let decoded = safeDecodePercent(rawPath)
            if decoded != rawPath { pathCandidates.append(decoded) }
        }
        let plainPath = url.path(percentEncoded: false)
        if !plainPath.isEmpty && !pathCandidates.contains(plainPath) {
            pathCandidates.append(plainPath)
            let decoded = safeDecodePercent(plainPath)
            if decoded != plainPath { pathCandidates.append(decoded) }
        }
        for p in pathCandidates where matches(destructivePathRe, p) {
            return true
        }

        var queryCandidates: [String] = []
        if let rawQuery = comps?.percentEncodedQuery, !rawQuery.isEmpty {
            queryCandidates.append("?\(rawQuery)")
            let decoded = safeDecodePercent(rawQuery)
            if decoded != rawQuery { queryCandidates.append("?\(decoded)") }
        }
        if let plainQuery = url.query(percentEncoded: false), !plainQuery.isEmpty {
            let q = "?\(plainQuery)"
            if !queryCandidates.contains(q) { queryCandidates.append(q) }
            let decoded = "?\(safeDecodePercent(plainQuery))"
            if !queryCandidates.contains(decoded) { queryCandidates.append(decoded) }
        }
        for q in queryCandidates where matches(destructiveQueryRe, q) {
            return true
        }

        // Structured query parameter scan (handles bare flags like `?delete`, `?del&x=1`, encoded keys/values).
        if let rawQuery = comps?.percentEncodedQuery, !rawQuery.isEmpty {
            for pair in rawQuery.split(separator: "&", omittingEmptySubsequences: true) {
                let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                let rawKey = String(kv[0]).replacingOccurrences(of: "+", with: " ")
                let rawVal = kv.count > 1 ? String(kv[1]).replacingOccurrences(of: "+", with: " ") : ""
                let k = safeDecodePercent(rawKey).trimmingCharacters(in: .whitespacesAndNewlines)
                let v = safeDecodePercent(rawVal).trimmingCharacters(in: .whitespacesAndNewlines)
                if matches(destructiveQueryKeyRe, k) { return true }
                if matches(destructiveActionKeyRe, k) && matches(destructiveActionValRe, v) { return true }
            }
        }

        // SPA hash routes (`#/delete/abc`, `#/d/token`, `#?action=delete`).
        if let rawFragment = comps?.percentEncodedFragment, !rawFragment.isEmpty {
            let hashCandidates = [rawFragment, safeDecodePercent(rawFragment)]
            for h in hashCandidates {
                if matches(destructivePathRe, h) || matches(destructiveQueryRe, h) {
                    return true
                }
            }
        }

        return false
    }

    /// Returns true for destructive/management endpoints on short-media hosts (e.g. `drrop.cc/d/<token>`,
    /// `/delete.php`, `/d;v=1`, `/d%5ctoken`, `?delete`, `#/delete/abc`, `m.drrop.cc/d/...`).
    /// Callers must NEVER auto-fetch, preview, proxy, clip, or unfurl these URLs.
    public static func isDestructiveURL(_ raw: String?) -> Bool {
        guard let raw else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let cleaned = trailingPunctRe.stringByReplacingMatches(
            in: trimmed,
            range: NSRange(trimmed.startIndex..., in: trimmed),
            withTemplate: ""
        )
        if !cleaned.isEmpty, checkSingleDestructiveCandidate(cleaned) { return true }
        if cleaned != trimmed, checkSingleDestructiveCandidate(trimmed) { return true }
        return false
    }

    public static func parse(_ raw: String?) -> ParsedShortMediaLink? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 512 else { return nil }
        let cleaned = trailingPunctRe.stringByReplacingMatches(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed), withTemplate: "")
        guard !isDestructiveURL(cleaned),
              let url = URL(string: cleaned),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              url.user == nil, url.password == nil,
              (url.port == nil || (scheme == "http" && url.port == 80) || (scheme == "https" && url.port == 443)),
              let rawHost = url.host()?.lowercased(),
              let canonicalHost = hostMap[rawHost] else {
            return nil
        }
        let segs = url.path().split(separator: "/").map(String.init)
        if canonicalHost == "meee.com.tw" {
            // Single-segment `meee.com.tw/<id>` stays a direct inline image link; only 2-segment album/video routes resolve as short media.
            guard segs.count == 2 else { return nil }
            let prefix = segs[0].lowercased()
            let code = segs[1]
            guard meeeSubpathPrefixes.contains(prefix),
                  codeRe.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) != nil,
                  rasterExtRe.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) == nil,
                  !reservedPaths.contains(code.lowercased()) else {
                return nil
            }
            return ParsedShortMediaLink(host: canonicalHost, code: code, canonicalUrl: "https://meee.com.tw/\(prefix)/\(code)")
        }
        if canonicalHost == "drrop.cc" {
            if segs.count == 2 {
                let prefix = segs[0].lowercased()
                let code = segs[1]
                guard drropSubpathPrefixes.contains(prefix),
                      codeRe.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) != nil,
                      rasterExtRe.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) == nil,
                      !reservedPaths.contains(code.lowercased()) else {
                    return nil
                }
                return ParsedShortMediaLink(host: canonicalHost, code: code, canonicalUrl: "https://drrop.cc/\(prefix)/\(code)")
            }
            guard segs.count == 1 else { return nil }
            let code = segs[0]
            guard codeRe.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) != nil,
                  rasterExtRe.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) == nil,
                  !reservedPaths.contains(code.lowercased()) else {
                return nil
            }
            return ParsedShortMediaLink(host: canonicalHost, code: code, canonicalUrl: "https://drrop.cc/\(code)")
        }
        guard segs.count == 1 else { return nil }
        let code = segs[0]
        guard codeRe.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) != nil,
              rasterExtRe.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) == nil,
              !reservedPaths.contains(code.lowercased()) else {
            return nil
        }
        return ParsedShortMediaLink(host: canonicalHost, code: code, canonicalUrl: "https://\(canonicalHost)/\(code)")
    }

    /// Stricter default-suppress hosted URL check matching `src/domain/shortMediaLink.ts` (#140):
    /// suppresses destructive URLs, short-media site assets/OG images, and ALL `lurl.cc`/`myppt.cc`/`risu.io`/
    /// `drrop.cc`/`oktw.cc` URLs (including subdomains like `cdn.drrop.cc`, `i.oktw.cc`, `m.drrop.cc`, `m.oktw.cc`).
    public static func isHostedURL(_ raw: String?) -> Bool {
        guard let raw else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if isDestructiveURL(trimmed) { return true }
        let parseInput = trimmed.contains("\\") ? trimmed.replacingOccurrences(of: "\\", with: "/") : trimmed
        guard let url = URL(string: parseInput),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let rawHost = url.host(),
              isHostFamily(rawHost) else {
            return false
        }
        let host = normalizeHost(rawHost)
        let path = url.path()

        if host == "ppt.cc" || host.hasSuffix(".ppt.cc") {
            if matches(rasterExtRe, path) { return matches(siteAssetPathRe, path) }
            return true
        }
        if host == "meee.com.tw" || host.hasSuffix(".meee.com.tw") {
            if host == "i.meee.com.tw" {
                if matches(rasterExtRe, path) { return matches(siteAssetPathRe, path) }
                return true
            }
            if host != "meee.com.tw" && host != "www.meee.com.tw" {
                return true
            }
            let segs = path.split(separator: "/").map(String.init)
            if segs.count == 2 && meeeSubpathPrefixes.contains(segs[0].lowercased()) {
                return true
            }
            return matches(siteAssetPathRe, path)
        }
        if host == "duk.tw" || host.hasSuffix(".duk.tw") {
            if matches(rasterExtRe, path) { return matches(siteAssetPathRe, path) }
            return true
        }
        // All other short-media families (`lurl.cc`, `myppt.cc`, `risu.io`, `drrop.cc`, `oktw.cc` & all subdomains)
        // are suppressed from inline image rendering by default.
        return true
    }

    /// Extracts deduplicated short-media links from a card's TipTap content (links + plain text) and title.
    public static func extractFromCard(_ card: Card, limit: Int = 6) -> [ParsedShortMediaLink] {
        guard limit > 0 else { return [] }
        var out: [ParsedShortMediaLink] = []
        var seen = Set<String>()
        func consider(_ raw: String) {
            guard out.count < limit, let parsed = parse(raw) else { return }
            if seen.insert(parsed.canonicalUrl).inserted {
                out.append(parsed)
            }
        }
        for url in Doc.linkUrls(card.content) {
            consider(url)
            if out.count >= limit { return out }
        }
        for part in Doc.splitLinks(Doc.plainText(card.content)) {
            if let href = part.href { consider(href) }
            if out.count >= limit { return out }
        }
        if !card.title.isEmpty {
            for part in Doc.splitLinks(card.title) {
                if let href = part.href { consider(href) }
                if out.count >= limit { return out }
            }
        }
        return out
    }

    /// Builds up to 4 deduplicated Taiwan UTC+8 `MMDD` date password candidates (`postCreatedAt`, today, yesterday).
    public static func buildDatePasswordCandidates(postCreatedAt: Int64? = nil, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> [String] {
        var out: [String] = []
        var seen = Set<String>()
        func add(_ ms: Int64?) {
            guard let ms, ms > 0 else { return }
            let code = formatTaipeiMmdd(ms: ms)
            if seen.insert(code).inserted { out.append(code) }
        }
        add(postCreatedAt)
        add(nowMs)
        add(nowMs - 86_400_000)
        return Array(out.prefix(4))
    }

    public static func formatTaipeiMmdd(ms: Int64) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 8 * 3600)!
        let date = Date(timeIntervalSince1970: Double(ms) / 1000.0)
        let comps = cal.dateComponents([.month, .day], from: date)
        return String(format: "%02d%02d", comps.month ?? 1, comps.day ?? 1)
    }
}

// MARK: - Feed Display & Comments Helpers (`src/domain/feedDisplay.ts`)

public struct FeedHeaderInfo: Sendable, Equatable {
    public let primary: String
    public let primaryTitle: String?
    public let destination: String?
    public let primaryIsSource: Bool
    public let category: String?
    public let sourceLabel: String
}

public struct ParsedFeedTitle: Sendable, Equatable {
    public let category: String?
    public let displayTitle: String
}

public struct MergedPttComment: Sendable, Hashable, Identifiable {
    public let tag: String
    public let userId: String
    public let content: String
    public let time: String
    public let floor: Int
    public let endFloor: Int
    public let lineCount: Int
    public let id: String
}

public struct YouTubeEmbedInfo: Sendable, Hashable {
    public let videoId: String
    public let startSeconds: Int?
    public let isShort: Bool
    public let canonicalUrl: String
    public let thumbnailUrl: String
    public let embedUrl: String
}

public struct PttFeedUrlFilters: Sendable, Equatable {
    public var minPush: Int
    public var skipAnnouncements: Bool
    public var titleTags: [String]
    public var keywords: [String]
    public var authors: [String]

    public init(minPush: Int = 0, skipAnnouncements: Bool = true, titleTags: [String] = [], keywords: [String] = [], authors: [String] = []) {
        self.minPush = minPush
        self.skipAnnouncements = skipAnnouncements
        self.titleTags = titleTags
        self.keywords = keywords
        self.authors = authors
    }
}

public enum FeedDisplay {
    private static let anonymousNames: Set<String> = ["匿名", "匿名用戶", "anonymous", "dcard", "dcard卡友", "卡友"]
    private static let impressionNoiseRe = try! NSRegularExpression(pattern: "^\\d+(?:[.,]\\d+)?\\s*[kKmM萬億]?\\+?\\s*次(?:曝光|瀏覽|觀看|閱讀)$")
    private static let pttTitleCatRe = try! NSRegularExpression(pattern: "^((?:(?:Re|Fw)\\s*:\\s*)*)(?:\\[([^\\]\\r\\n]{1,12})\\]|［([^］\\r\\n]{1,12})］)\\s*(.*)$", options: [.caseInsensitive])
    private static let numericCatRe = try! NSRegularExpression(pattern: "^[\\d,/\\-.:]+(?:st|nd|rd|th)?$", options: [.caseInsensitive])
    private static let pttFilterSuffixRe = try! NSRegularExpression(pattern: "\\s*\\((?:爆|≥\\d+推)\\)\\s*$")
    private static let compositeSpaceRe = try! NSRegularExpression(pattern: "[&+/|,、]")
    private static let bareUrlRe = try! NSRegularExpression(pattern: "https?://[^\\s<>\"'\\u3000-\\u303f\\uff00-\\uffef\\u4e00-\\u9fff]+", options: [.caseInsensitive])
    private static let trailingUrlPunctRe = try! NSRegularExpression(pattern: "[.,;:!?)\\]】」）。，、]+$")
    private static let dcardMegapxRe = try! NSRegularExpression(pattern: "^https?://(?:megapx-assets|megapx)\\.dcard\\.tw/(?:v1/)?images/([0-9a-f-]{16,64})(?:/([^/?#]+))?/?(?:[?#].*)?$", options: [.caseInsensitive])
    private static let imgurIdRe = try! NSRegularExpression(pattern: "^https?://(?:i\\.imgur\\.com|imgur\\.com|m\\.imgur\\.com|imgur\\.dcard\\.tw)/([A-Za-z0-9]{5,12})(?:[sbtmlh])?(?:\\.(?:jpe?g|png|webp|gif))?(?:[?#].*)?$", options: [.caseInsensitive])
    private static let ytThumbRe = try! NSRegularExpression(pattern: "^https?://i\\d?\\.ytimg\\.com/vi/([A-Za-z0-9_-]{11})/", options: [.caseInsensitive])
    private static let pttMergeNewlinePrevRe = try! NSRegularExpression(pattern: "[。！？!?…」】》)~～]$")
    private static let pttMergeNewlineNextRe = try! NSRegularExpression(pattern: "^(?:\\d+[.、)]|[-•*#>@]|Re:)", options: [.caseInsensitive])
    private static let pttMergeSpacePrevRe = try! NSRegularExpression(pattern: "[A-Za-z0-9,.;:]$")
    private static let pttMergeSpaceNextRe = try! NSRegularExpression(pattern: "^[A-Za-z0-9]")
    private static let pttTimeRe = try! NSRegularExpression(pattern: "(?:(\\d{1,2})/(\\d{1,2})\\s+)?(\\d{1,2}):(\\d{2})(?::(\\d{2}))?")
    private static let ytIdRe = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{11}$")
    private static let ytTimeRe = try! NSRegularExpression(pattern: "^(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s?)?$", options: [.caseInsensitive])
    private static let ytHosts: Set<String> = ["youtu.be", "youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com"]

    public static func isPublicHost(_ rawHost: String) -> Bool {
        var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
        while host.hasSuffix(".") { host.removeLast() }
        guard !host.isEmpty, !host.contains("%"), (host.contains(".") || host.contains(":")) else { return false }
        if host == "localhost" || host == "metadata.goog" || host.hasSuffix(".localhost") || host.hasSuffix(".local") ||
            host.hasSuffix(".localdomain") || host.hasSuffix(".internal") || host.hasSuffix(".intranet") ||
            host.hasSuffix(".corp") || host.hasSuffix(".lan") || host.hasSuffix(".home") ||
            host.hasSuffix(".private") || host.hasSuffix(".arpa") {
            return false
        }
        // Literal IPv4 (reject octal/hex/shorthand numeric IPv4 forms such as 0177.0.0.1, 127.1, 0x7f.0.0.1)
        let v4Parts = host.split(separator: ".", omittingEmptySubsequences: false)
        if v4Parts.contains(where: \.isEmpty) { return false }
        let lastLabel = v4Parts.last ?? ""
        let looksNumericV4 = (!lastLabel.isEmpty && lastLabel.allSatisfy({ $0.isASCII && $0.isNumber }))
            || (lastLabel.hasPrefix("0x") && lastLabel.count > 2 && lastLabel.dropFirst(2).allSatisfy({ $0.isASCII && $0.isHexDigit }))
        if looksNumericV4 {
            guard v4Parts.count == 4,
                  v4Parts.allSatisfy({ part in
                      !part.isEmpty && part.allSatisfy({ $0.isASCII && $0.isNumber }) && (part.count == 1 || !part.hasPrefix("0"))
                  }) else {
                return false
            }
            let octets = v4Parts.compactMap { Int($0) }
            guard octets.count == 4, octets.allSatisfy({ (0...255).contains($0) }) else { return false }
            let (b0, b1, b2) = (octets[0], octets[1], octets[2])
            if b0 == 0 || b0 == 10 || b0 == 127 { return false }
            if b0 == 100 && (64...127).contains(b1) { return false }
            if b0 == 169 && b1 == 254 { return false }
            if b0 == 172 && (16...31).contains(b1) { return false }
            if b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2) { return false }
            if b0 == 192 && b1 == 88 && b2 == 99 { return false }
            if b0 == 192 && b1 == 168 { return false }
            if b0 == 198 && (b1 == 18 || b1 == 19) { return false }
            if b0 == 198 && b1 == 51 && b2 == 100 { return false }
            if b0 == 203 && b1 == 0 && b2 == 113 { return false }
            if b0 >= 224 { return false }
            return true
        }
        // Literal IPv6: parse canonically with inet_pton so zero-padded forms (e.g. 2001:00:0::1) cannot bypass prefix checks.
        if host.contains(":") {
            var addr6 = in6_addr()
            guard host.withCString({ inet_pton(AF_INET6, $0, &addr6) }) == 1 else { return false }
            let b = withUnsafeBytes(of: &addr6) { Array($0) }
            guard b.count == 16 else { return false }
            // Require Global Unicast 2000::/3 (excludes ::, ::1, ::ffff:0:0/96, fc00::/7, fe80::/10, ff00::/8).
            guard (b[0] & 0xE0) == 0x20 else { return false }
            // Exclude 2001:0000::/32 (Teredo), 2001:db8::/32 (Docs), 2002::/16 (6to4), 3fff::/20 (Docs).
            if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x00 { return false }
            if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0D && b[3] == 0xB8 { return false }
            if b[0] == 0x20 && b[1] == 0x02 { return false }
            if b[0] == 0x3F && b[1] == 0xFF && (b[2] & 0xF0) == 0x00 { return false }
            return true
        }
        return true
    }

    public static func cleanPublicHttpUrl(_ raw: String?) -> String? {
        guard let url = PttFeeds.safeHttpURL(raw), let host = url.host(), isPublicHost(host) else {
            return nil
        }
        return url.absoluteString
    }

    public static func isGenericAnonymousAuthor(_ raw: String?) -> Bool {
        guard let raw else { return true }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return true }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("[object ") { return true }
        if impressionNoiseRe.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) != nil {
            return true
        }
        let stripped = lower.hasPrefix("@") ? String(lower.dropFirst()) : lower
        return anonymousNames.contains(stripped)
    }

    public static func avatarInitial(_ name: String?) -> String {
        var s = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasPrefix("@") { s.removeFirst() }
        s = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = s.unicodeScalars.first else { return "?" }
        return String(first).uppercased()
    }

    /// Deterministic 0..<7 color bucket matching Web's `senderColor`.
    public static func senderColorIndex(_ seed: String) -> Int {
        var hash: UInt32 = 0
        for unit in seed.lowercased().utf16 {
            hash = hash &* 31 &+ UInt32(unit)
        }
        return Int(hash % 7)
    }

    public static func parseFeedTitle(feed: CardFeedSource?, rawTitle: String) -> ParsedFeedTitle {
        let original = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard feed?.platform.lowercased() == "ptt", !original.isEmpty,
              let m = pttTitleCatRe.firstMatch(in: original, range: NSRange(original.startIndex..., in: original)) else {
            return ParsedFeedTitle(category: nil, displayTitle: original)
        }
        let catRange = m.range(at: 2).location != NSNotFound ? m.range(at: 2) : m.range(at: 3)
        guard catRange.location != NSNotFound,
              let cr = Range(catRange, in: original),
              let rr = Range(m.range(at: 4), in: original) else {
            return ParsedFeedTitle(category: nil, displayTitle: original)
        }
        let category = String(original[cr]).trimmingCharacters(in: .whitespacesAndNewlines)
        let rest = String(original[rr]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !category.isEmpty, !rest.isEmpty,
              numericCatRe.firstMatch(in: category, range: NSRange(category.startIndex..., in: category)) == nil else {
            return ParsedFeedTitle(category: nil, displayTitle: original)
        }
        var prefix = ""
        if m.range(at: 1).location != NSNotFound, let pr = Range(m.range(at: 1), in: original) {
            let rawPrefix = String(original[pr]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !rawPrefix.isEmpty {
                prefix = rawPrefix
                    .replacingOccurrences(of: "\\s*:\\s*", with: ": ", options: .regularExpression)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        let display = prefix.isEmpty ? rest : "\(prefix) \(rest)"
        return ParsedFeedTitle(category: category, displayTitle: display)
    }

    public static func formatSourceLabel(_ feed: CardFeedSource) -> String {
        let p = feed.platform.lowercased()
        if p == "ptt" {
            if let b = feed.pttBoard, !b.isEmpty { return "PTT \(b)" }
            if let s = feed.source, !s.isEmpty {
                return pttFilterSuffixRe.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "").trimmingCharacters(in: .whitespacesAndNewlines)
            }
            return "PTT"
        }
        if p == "dcard" {
            if let forum = feed.dcardForum ?? feed.dcardForumName {
                return "Dcard \(DcardFeeds.forumDisplayName(alias: feed.dcardForum, explicitName: feed.dcardForumName ?? forum))"
            }
            return "Dcard"
        }
        if p == "reddit" {
            if let s = feed.source, !s.isEmpty { return s }
            return "Reddit"
        }
        if ["instagram", "threads", "x", "facebook"].contains(p) {
            return feed.platformLabel
        }
        if let s = feed.source, !s.isEmpty { return s }
        if let rawUrl = feed.url, let host = URL(string: rawUrl)?.host() {
            return host.lowercased().hasPrefix("www.") ? String(host.dropFirst(4)) : host
        }
        return feed.platformLabel
    }

    private static func normalizeSpaceKey(_ s: String) -> String {
        let cleaned = pttFilterSuffixRe.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let noR = cleaned.hasPrefix("r/") ? String(cleaned.dropFirst(2)) : cleaned
        return noR.replacingOccurrences(of: "[\\s_-]+", with: " ", options: .regularExpression)
    }

    public static func isSourceRedundant(_ feed: CardFeedSource, currentSpaceName: String?) -> Bool {
        guard let space = currentSpaceName?.trimmingCharacters(in: .whitespacesAndNewlines), !space.isEmpty else {
            return false
        }
        let spaceKey = normalizeSpaceKey(space)
        let isComposite = compositeSpaceRe.firstMatch(in: space, range: NSRange(space.startIndex..., in: space)) != nil
        let sourceLabel = formatSourceLabel(feed)
        let sourceKey = normalizeSpaceKey(sourceLabel)
        if spaceKey == sourceKey { return true }

        let p = feed.platform.lowercased()
        if p == "ptt", let board = feed.pttBoard, !board.isEmpty {
            let bKey = normalizeSpaceKey(board)
            if spaceKey == bKey || spaceKey == "ptt \(bKey)" { return true }
            return false
        }
        if p == "dcard" {
            let alias = feed.dcardForum.map(normalizeSpaceKey)
            let label = feed.dcardForumName.map(normalizeSpaceKey) ?? feed.dcardForum.map { normalizeSpaceKey(DcardFeeds.forumDisplayName(alias: $0)) }
            if let a = alias, spaceKey == a || spaceKey == "dcard \(a)" { return true }
            if let l = label, spaceKey == l || spaceKey == "dcard \(l)" { return true }
            if alias == nil && label == nil && spaceKey == "dcard" { return true }
            return false
        }
        if ["instagram", "threads", "x", "facebook", "youtube"].contains(p) {
            let pKey = normalizeSpaceKey(feed.platformLabel)
            if spaceKey == pKey || (!isComposite && spaceKey.hasPrefix("\(pKey) ")) { return true }
        }
        return false
    }

    public static func formatFeedHeader(
        _ feed: CardFeedSource,
        currentSpaceName: String? = nil,
        alwaysShowSource: Bool = false,
        title: String = ""
    ) -> FeedHeaderInfo {
        let sourceLabel = formatSourceLabel(feed)
        let parsedTitle = parseFeedTitle(feed: feed, rawTitle: title)
        let p = feed.platform.lowercased()

        let authorLabel: String?
        var primaryTitle: String? = nil
        if let rawAuthor = feed.author?.trimmingCharacters(in: .whitespacesAndNewlines), !rawAuthor.isEmpty {
            if p == "ptt" {
                let id = PttFeeds.extractAuthorId(rawAuthor)
                authorLabel = id.isEmpty ? rawAuthor : id
                if authorLabel != rawAuthor { primaryTitle = rawAuthor }
            } else if p == "dcard", isGenericAnonymousAuthor(rawAuthor) {
                authorLabel = "匿名"
            } else {
                authorLabel = rawAuthor
            }
        } else {
            authorLabel = nil
        }

        let redundant = !alwaysShowSource && isSourceRedundant(feed, currentSpaceName: currentSpaceName)
        var displayDest: String? = redundant ? nil : sourceLabel
        if let dest = displayDest, let space = currentSpaceName?.trimmingCharacters(in: .whitespacesAndNewlines), !space.isEmpty {
            let isComposite = compositeSpaceRe.firstMatch(in: space, range: NSRange(space.startIndex..., in: space)) != nil
            let sLower = space.lowercased()
            if !isComposite {
                if p == "ptt", (sLower == "ptt" || sLower.hasPrefix("ptt ")), dest.lowercased().hasPrefix("ptt ") {
                    displayDest = String(dest.dropFirst(4))
                } else if p == "dcard", (sLower == "dcard" || sLower.hasPrefix("dcard ")), dest.lowercased().hasPrefix("dcard ") {
                    displayDest = String(dest.dropFirst(6))
                }
            }
        }

        let primary: String
        let destination: String?
        let primaryIsSource: Bool
        if let authorLabel, !authorLabel.isEmpty {
            primary = authorLabel
            destination = (displayDest?.lowercased() == authorLabel.lowercased()) ? nil : displayDest
            primaryIsSource = false
        } else {
            primary = displayDest ?? sourceLabel
            destination = nil
            primaryIsSource = !redundant
        }

        var category = parsedTitle.category
        if let cat = category, cat.lowercased() == primary.lowercased() || cat.lowercased() == destination?.lowercased() {
            category = nil
        }
        return FeedHeaderInfo(
            primary: primary,
            primaryTitle: primaryTitle,
            destination: destination,
            primaryIsSource: primaryIsSource,
            category: category,
            sourceLabel: sourceLabel
        )
    }

    public static func effectiveCommentCount(_ feed: CardFeedSource, liveCount: Int? = nil) -> Int {
        if let live = liveCount, live > 0 { return live }
        let p = feed.platform.lowercased()
        if p == "ptt" {
            let count = max(0, feed.pttCommentCount ?? 0)
            let score = abs(feed.pttPushScore ?? 0)
            let boom = feed.pttPushLabel?.trimmingCharacters(in: .whitespacesAndNewlines) == "爆" ? 100 : 0
            return max(count, score, boom)
        }
        if p == "dcard" {
            return max(0, feed.dcardCommentCount ?? 0, feed.dcardComments.count)
        }
        return 0
    }

    public static func formatRelativeTime(ms: Int64, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        guard ms > 0 else { return "" }
        let diff = max(0, nowMs - ms)
        if diff < 60_000 { return "now" }
        if diff < 3_600_000 { return "\(diff / 60_000)m" }
        if diff < 86_400_000 { return "\(diff / 3_600_000)h" }
        if diff < 7 * 86_400_000 { return "\(diff / 86_400_000)d" }
        let date = Date(timeIntervalSince1970: Double(ms) / 1000.0)
        let now = Date(timeIntervalSince1970: Double(nowMs) / 1000.0)
        let cal = Calendar.current
        let sameYear = cal.component(.year, from: date) == cal.component(.year, from: now)
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = sameYear ? "MMM d" : "MMM d, yyyy"
        return df.string(from: date)
    }

    /// Evaluates Tapestry soft-mute mufflers (`mutedAuthors` then `mutedKeywords`).
    public static func feedMuteReason(feed: CardFeedSource?, textHaystack: String, settings: Vault.FeedSettings?) -> String? {
        guard let settings else { return nil }
        if let mutedAuthors = settings.mutedAuthors, !mutedAuthors.isEmpty, let feed {
            let rawAuthor = feed.author?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let authorAllowed = !isGenericAnonymousAuthor(rawAuthor)
            let authorNorm = stripLeadingAt(rawAuthor).lowercased()
            let authorBase = PttFeeds.extractAuthorId(rawAuthor).lowercased()
            let sourceNorm = (feed.source ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            for muted in mutedAuthors {
                let m = stripLeadingAt(muted).lowercased()
                let mBase = PttFeeds.extractAuthorId(muted).lowercased()
                guard !m.isEmpty else { continue }
                if authorAllowed && (authorNorm == m || (!authorBase.isEmpty && (authorBase == m || authorBase == mBase))) {
                    return "@\(stripLeadingAt(muted))"
                }
                if !sourceNorm.isEmpty && sourceNorm == m {
                    return stripLeadingAt(muted)
                }
            }
        }
        if let mutedKeywords = settings.mutedKeywords, !mutedKeywords.isEmpty {
            let hay = textHaystack.lowercased()
            for kw in mutedKeywords where !kw.isEmpty {
                if hay.contains(kw.lowercased()) { return kw }
            }
        }
        return nil
    }

    private static func stripLeadingAt(_ s: String) -> String {
        var out = s.trimmingCharacters(in: .whitespacesAndNewlines)
        while out.hasPrefix("@") { out.removeFirst() }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: PTT Comment Merging

    public static func parsePttCommentEpoch(_ time: String, postCreatedAt: Int64?, nowMs: Int64) -> Int64? {
        let trimmed = time.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let m = pttTimeRe.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
              let hrR = Range(m.range(at: 3), in: trimmed),
              let minR = Range(m.range(at: 4), in: trimmed),
              let hour = Int(trimmed[hrR]), let minute = Int(trimmed[minR]),
              (0...23).contains(hour), (0...59).contains(minute) else {
            return nil
        }
        let sec: Int
        if m.range(at: 5).location != NSNotFound,
           let sr = Range(m.range(at: 5), in: trimmed),
           let parsedSec = Int(trimmed[sr]) {
            sec = parsedSec
        } else {
            sec = 0
        }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 8 * 3600)!
        let refMs = (postCreatedAt ?? 0) > 0 ? postCreatedAt! : nowMs
        let refDate = Date(timeIntervalSince1970: Double(refMs) / 1000.0)
        var comps = cal.dateComponents([.year, .month, .day], from: refDate)
        if m.range(at: 1).location != NSNotFound, m.range(at: 2).location != NSNotFound,
           let moR = Range(m.range(at: 1), in: trimmed), let dyR = Range(m.range(at: 2), in: trimmed),
           let mo = Int(trimmed[moR]), let dy = Int(trimmed[dyR]),
           (1...12).contains(mo), (1...31).contains(dy) {
            comps.month = mo
            comps.day = dy
        }
        comps.hour = hour
        comps.minute = minute
        comps.second = sec
        guard var candidate = cal.date(from: comps) else { return nil }
        if let postMs = postCreatedAt, postMs > 0 {
            let postDate = Date(timeIntervalSince1970: Double(postMs) / 1000.0)
            // Year rollover (Dec post with Jan comment)
            if candidate.timeIntervalSince(postDate) < -180 * 86400 {
                comps.year = (comps.year ?? 2026) + 1
                candidate = cal.date(from: comps) ?? candidate
            }
        }
        return Int64(candidate.timeIntervalSince1970 * 1000)
    }

    public static func pttLineJoinSeparator(prevLine: String, nextLine: String, userId: String) -> String {
        let prev = prevLine.trimmingCharacters(in: .whitespaces)
        let next = nextLine.trimmingCharacters(in: .whitespaces)
        if prev.isEmpty || next.isEmpty { return "\n" }
        if bareUrlRe.firstMatch(in: prev, range: NSRange(prev.startIndex..., in: prev)) != nil,
           prev.range(of: "https?://\\S+$", options: [.regularExpression, .caseInsensitive]) != nil {
            return "\n"
        }
        if next.lowercased().hasPrefix("http://") || next.lowercased().hasPrefix("https://") { return "\n" }
        if pttMergeNewlinePrevRe.firstMatch(in: prev, range: NSRange(prev.startIndex..., in: prev)) != nil { return "\n" }
        if pttMergeNewlineNextRe.firstMatch(in: next, range: NSRange(next.startIndex..., in: next)) != nil { return "\n" }
        let prevCols = PttReflow.displayWidth(prev)
        if prevCols < 34 && PttReflow.displayWidth(userId) + prevCols < 46 { return "\n" }
        if pttMergeSpacePrevRe.firstMatch(in: prev, range: NSRange(prev.startIndex..., in: prev)) != nil &&
            pttMergeSpaceNextRe.firstMatch(in: next, range: NSRange(next.startIndex..., in: next)) != nil {
            return " "
        }
        return ""
    }

    public static func joinSplitPttCommentLines(_ prevLine: String, _ nextLine: String, userId: String) -> String {
        let prev = prevLine.trimmingCharacters(in: .whitespacesAndNewlines)
        let next = nextLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if prev.isEmpty { return next }
        if next.isEmpty { return prev }
        let sep = pttLineJoinSeparator(prevLine: prev, nextLine: next, userId: userId)
        return prev + sep + next
    }

    public static func mergePttComments(
        _ comments: [PttComment],
        postCreatedAt: Int64? = nil,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> [MergedPttComment] {
        struct Acc {
            var tag: String
            var userId: String
            var userKey: String
            var content: String
            var lastLine: String
            var time: String
            var lastTime: String
            var firstEpoch: Int64?
            var lastEpoch: Int64?
            var floor: Int
            var endFloor: Int
            var lineCount: Int
        }
        var accs: [Acc] = []
        for (idx, c) in comments.enumerated() {
            let floor = idx + 1
            let userKey = c.userId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let cleanedTime = c.time.trimmingCharacters(in: .whitespacesAndNewlines)
            let epoch = parsePttCommentEpoch(cleanedTime, postCreatedAt: postCreatedAt, nowMs: nowMs)
            let trimmedContent = c.content.trimmingCharacters(in: .whitespacesAndNewlines)

            var canMerge = false
            if let last = accs.last,
               !userKey.isEmpty,
               last.userKey == userKey,
               last.lineCount < 12,
               c.tag == "→" {
                if let ep = epoch, let prevLast = last.lastEpoch, let prevFirst = last.firstEpoch {
                    let step = ep - prevLast
                    let span = ep - prevFirst
                    canMerge = step >= 0 && step <= 60_000 && span >= 0 && span <= 120_000
                } else {
                    canMerge = !cleanedTime.isEmpty && cleanedTime == last.lastTime
                }
            }

            if canMerge {
                var last = accs.removeLast()
                if trimmedContent.isEmpty {
                    last.lastLine = ""
                } else if last.lastLine.isEmpty {
                    last.content = last.content.isEmpty ? trimmedContent : "\(last.content)\n\(trimmedContent)"
                    last.lastLine = trimmedContent
                } else {
                    let sep = pttLineJoinSeparator(prevLine: last.lastLine, nextLine: trimmedContent, userId: last.userId)
                    last.content = last.content + sep + trimmedContent
                    last.lastLine = trimmedContent
                }
                last.endFloor = floor
                last.lineCount += 1
                last.lastTime = cleanedTime
                if let epoch { last.lastEpoch = epoch }
                accs.append(last)
            } else {
                accs.append(Acc(
                    tag: c.tag,
                    userId: c.userId,
                    userKey: userKey,
                    content: trimmedContent,
                    lastLine: trimmedContent,
                    time: cleanedTime,
                    lastTime: cleanedTime,
                    firstEpoch: epoch,
                    lastEpoch: epoch,
                    floor: floor,
                    endFloor: floor,
                    lineCount: 1
                ))
            }
        }
        return accs.map {
            MergedPttComment(
                tag: $0.tag,
                userId: $0.userId,
                content: $0.content,
                time: $0.time,
                floor: $0.floor,
                endFloor: $0.endFloor,
                lineCount: $0.lineCount,
                id: "\($0.floor)-\($0.userId)-\($0.time)"
            )
        }
    }

    // MARK: Inline Images, YouTube, Excerpt & URL Filters

    public static func extractBareUrls(_ text: String) -> [String] {
        let matches = bareUrlRe.matches(in: text, range: NSRange(text.startIndex..., in: text))
        return matches.compactMap { m -> String? in
            guard let r = Range(m.range, in: text) else { return nil }
            let raw = String(text[r])
            return trailingUrlPunctRe.stringByReplacingMatches(in: raw, range: NSRange(raw.startIndex..., in: raw), withTemplate: "")
        }
    }

    public static func resolveInlineImageUrl(_ raw: String, feedImageSet: Set<String> = []) -> String? {
        let trimmed = trailingUrlPunctRe.stringByReplacingMatches(
            in: raw.trimmingCharacters(in: .whitespacesAndNewlines),
            range: NSRange(raw.trimmingCharacters(in: .whitespacesAndNewlines).startIndex..., in: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
            withTemplate: ""
        )
        guard !trimmed.isEmpty else { return nil }
        if ShortMediaLink.isDestructiveURL(trimmed) || ShortMediaLink.parse(trimmed) != nil || ShortMediaLink.isHostedURL(trimmed) { return nil }

        // Dcard bare-UUID megapx URL resolution
        if let m = dcardMegapxRe.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
           let uuidR = Range(m.range(at: 1), in: trimmed) {
            let uuid = String(trimmed[uuidR]).lowercased()
            let hasVariant = m.range(at: 2).location != NSNotFound
            if !hasVariant {
                let best = feedImageSet
                    .filter { $0.lowercased().contains("/images/\(uuid)/") }
                    .max { dcardVariantRank($0) < dcardVariantRank($1) }
                return best ?? "https://megapx-assets.dcard.tw/images/\(uuid)/full.jpeg"
            }
        }

        if let pttImg = PttFeeds.normalizeImageURL(trimmed), let host = pttImg.host(), isPublicHost(host) {
            return pttImg.absoluteString
        }
        guard let clean = cleanPublicHttpUrl(trimmed) else { return nil }
        if feedImageSet.contains(clean) || feedImageSet.contains(trimmed) { return clean }
        if let url = URL(string: clean), let host = url.host()?.lowercased() {
            if ["megapx-assets.dcard.tw", "megapx.dcard.tw", "imgur.dcard.tw", "sticker-assets.dcard.tw"].contains(host) {
                return clean
            }
            if host == "pbs.twimg.com" && url.path().hasPrefix("/media/") {
                return clean
            }
        }
        return nil
    }

    private static func dcardVariantRank(_ url: String) -> Int {
        let lower = url.lowercased()
        if lower.contains("/orig.") { return 4 }
        if lower.contains("/full.") { return 3 }
        if lower.contains("/1280.") { return 2 }
        return 1
    }

    public static func dcardMegapxFallbackUrls(_ raw: String) -> [String] {
        guard let m = dcardMegapxRe.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)),
              let uuidR = Range(m.range(at: 1), in: raw) else {
            return []
        }
        let uuid = String(raw[uuidR]).lowercased()
        let candidates = [
            "https://megapx-assets.dcard.tw/images/\(uuid)/full.jpeg",
            "https://megapx-assets.dcard.tw/images/\(uuid)/orig.jpeg",
            "https://megapx-assets.dcard.tw/images/\(uuid)/1280.webp",
            "https://megapx-assets.dcard.tw/images/\(uuid)/640.jpeg",
        ]
        return candidates.filter { $0.lowercased() != raw.lowercased() }
    }

    public static func feedImageDedupeKey(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let m = dcardMegapxRe.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
           let r = Range(m.range(at: 1), in: trimmed) {
            return "dcard-megapx:\(trimmed[r].lowercased())"
        }
        if let m = imgurIdRe.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
           let r = Range(m.range(at: 1), in: trimmed) {
            return "imgur:\(trimmed[r])"
        }
        if let m = ytThumbRe.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
           let r = Range(m.range(at: 1), in: trimmed) {
            return "ytimg:\(trimmed[r])"
        }
        return trimmed
    }

    public static func parseYouTubeEmbed(_ raw: String?) -> YouTubeEmbedInfo? {
        guard let raw else { return nil }
        let cleaned = trailingUrlPunctRe.stringByReplacingMatches(
            in: raw.trimmingCharacters(in: .whitespacesAndNewlines),
            range: NSRange(raw.trimmingCharacters(in: .whitespacesAndNewlines).startIndex..., in: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
            withTemplate: ""
        )
        guard let url = PttFeeds.safeHttpURL(cleaned),
              let rawHost = url.host()?.lowercased() else {
            return nil
        }
        let host = rawHost.hasPrefix("www.") ? String(rawHost.dropFirst(4)) : rawHost
        guard ytHosts.contains(host) else { return nil }
        let comps = url.path().split(separator: "/").map(String.init)
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        var videoId: String?
        var isShort = false
        if host == "youtu.be" {
            videoId = comps.first
        } else if comps.first == "watch" {
            videoId = query.first(where: { $0.name == "v" })?.value
        } else if comps.count >= 2, ["shorts", "embed", "live", "v"].contains(comps[0]) {
            videoId = comps[1]
            isShort = comps[0] == "shorts"
        }
        guard let id = videoId,
              ytIdRe.firstMatch(in: id, range: NSRange(id.startIndex..., in: id)) != nil else {
            return nil
        }
        let startSeconds = parseYouTubeStart(query.first(where: { $0.name == "t" || $0.name == "start" })?.value)
        let canonical = startSeconds.map { "https://www.youtube.com/watch?v=\(id)&t=\($0)s" } ?? "https://www.youtube.com/watch?v=\(id)"
        let embed = startSeconds.map { "https://www.youtube-nocookie.com/embed/\(id)?autoplay=1&rel=0&start=\($0)" } ?? "https://www.youtube-nocookie.com/embed/\(id)?autoplay=1&rel=0"
        return YouTubeEmbedInfo(
            videoId: id,
            startSeconds: startSeconds,
            isShort: isShort,
            canonicalUrl: canonical,
            thumbnailUrl: "https://i.ytimg.com/vi/\(id)/hqdefault.jpg",
            embedUrl: embed
        )
    }

    private static func parseYouTubeStart(_ raw: String?) -> Int? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        if let secs = Int(raw), (1...86_400).contains(secs) { return secs }
        guard let m = ytTimeRe.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)) else { return nil }
        func parseGroup(_ idx: Int) -> Int? {
            guard m.range(at: idx).location != NSNotFound else { return 0 }
            guard let r = Range(m.range(at: idx), in: raw), let v = Int(raw[r]) else { return nil }
            return v
        }
        guard let h = parseGroup(1), let min = parseGroup(2), let s = parseGroup(3),
              (0...24).contains(h), (0...1_440).contains(min), (0...86_400).contains(s) else {
            return nil
        }
        let total = h * 3600 + min * 60 + s
        return (1...86_400).contains(total) ? total : nil
    }

    /// True when `raw` points to a Dcard sticker image (`sticker-assets.dcard.tw` or `*.dcard.tw/stickers/...`).
    public static func isDcardStickerUrl(_ raw: String?) -> Bool {
        DcardFeeds.isStickerURL(raw)
    }

    public static func feedPreviewExcerpt(
        content: JSONValue,
        feedImages: [String] = [],
        maxChars: Int = 360,
        platform: String? = nil,
        reflowPtt: Bool = false
    ) -> String {
        let imageSet = Set(feedImages)
        let effectiveDoc = (reflowPtt && platform?.lowercased() == "ptt")
            ? PttReflow.reflowDoc(content) { resolveInlineImageUrl($0, feedImageSet: imageSet) != nil }
            : content
        var parts: [String] = []
        func walk(_ node: JSONValue) {
            guard let obj = node.objectValue, let type = obj["type"]?.stringValue else { return }
            if type == "image" || type == "photo" { return }
            if type == "file" {
                if let t = obj["attrs"]?.objectValue?["transcript"]?.stringValue, !t.isEmpty {
                    parts.append(t)
                }
                return
            }
            if type == "hardBreak" { parts.append("\n"); return }
            if type == "cardLink" {
                if let lbl = obj["attrs"]?.objectValue?["label"]?.stringValue { parts.append(lbl) }
                return
            }
            if type == "text", let text = obj["text"]?.stringValue {
                if let marks = obj["marks"]?.arrayValue,
                   let link = marks.first(where: { $0.objectValue?["type"]?.stringValue == "link" }),
                   let href = link.objectValue?["attrs"]?.objectValue?["href"]?.stringValue,
                   resolveInlineImageUrl(href, feedImageSet: imageSet) != nil,
                   text.trimmingCharacters(in: .whitespacesAndNewlines) == href.trimmingCharacters(in: .whitespacesAndNewlines) {
                    return
                }
                parts.append(text)
                return
            }
            if let children = obj["content"]?.arrayValue {
                for child in children { walk(child) }
            }
            if ["paragraph", "heading", "codeBlock", "blockquote", "listItem", "taskItem"].contains(type) {
                parts.append("\n")
            }
        }
        walk(effectiveDoc)
        let raw = parts.joined()
        // Strip bare inline image URLs while preserving newlines.
        let ns = raw as NSString
        var stripped = ""
        var cursor = 0
        for m in bareUrlRe.matches(in: raw, range: NSRange(location: 0, length: ns.length)) {
            let candidate = ns.substring(with: m.range)
            if resolveInlineImageUrl(candidate, feedImageSet: imageSet) != nil {
                if m.range.location > cursor {
                    stripped += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
                }
                cursor = m.range.location + m.range.length
            }
        }
        if cursor < ns.length { stripped += ns.substring(from: cursor) }
        let cleaned = stripped
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.replacingOccurrences(of: "[ \\t]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces) }
            .joined(separator: "\n")
            .replacingOccurrences(of: "\\n{3,}", with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard cleaned.count > maxChars else { return cleaned }
        return String(cleaned.prefix(max(1, maxChars - 1))).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }

    /// Parses PTT board filter hash params encoded on `SpaceFeedItem.url` (`#minPush=...&skipAnn=0&tags=...&q=...&authors=...`).
    public static func parsePttFeedUrlFilters(_ urlString: String?) -> PttFeedUrlFilters {
        var out = PttFeedUrlFilters()
        guard let urlString, let hashIdx = urlString.firstIndex(of: "#") else { return out }
        let fragment = String(urlString[urlString.index(after: hashIdx)...])
        for pair in fragment.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1).map(String.init)
            guard kv.count == 2 else { continue }
            let k = kv[0]
            let v = kv[1].removingPercentEncoding ?? kv[1]
            switch k {
            case "minPush": out.minPush = max(0, min(100, Int(v) ?? 0))
            case "skipAnn": out.skipAnnouncements = (v != "0" && v.lowercased() != "false")
            case "tags": out.titleTags = v.split(separator: ",").map(String.init).filter { !$0.isEmpty }
            case "q": out.keywords = v.split(separator: ",").map(String.init).filter { !$0.isEmpty }
            case "authors": out.authors = v.split(separator: ",").map(String.init).filter { !$0.isEmpty }
            default: break
            }
        }
        return out
    }

    public static func pttFilterSummary(_ urlString: String?) -> String? {
        let f = parsePttFeedUrlFilters(urlString)
        var parts: [String] = []
        if f.minPush >= 100 { parts.append("爆 (100+)") }
        else if f.minPush > 0 { parts.append("≥\(f.minPush) 推") }
        if !f.skipAnnouncements { parts.append("Includes [公告]") }
        if !f.titleTags.isEmpty { parts.append(f.titleTags.map { "[\($0)]" }.joined(separator: " ")) }
        if !f.keywords.isEmpty { parts.append("Keywords: \(f.keywords.joined(separator: ", "))") }
        if !f.authors.isEmpty { parts.append("Authors: \(f.authors.joined(separator: ", "))") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

// MARK: - OPML Parse & Export (`src/domain/opml.ts`)

public struct OpmlFeedEntry: Sendable, Hashable, Identifiable {
    public let url: String
    public let title: String
    public let folder: String?
    public let platform: String
    public var id: String { url }

    public init(url: String, title: String, folder: String? = nil, platform: String = "rss") {
        self.url = url
        self.title = title
        self.folder = folder
        self.platform = platform
    }
}

public enum FeedOpml {
    public static let maxOpmlBytes = 2_000_000
    private static let commentRe = try! NSRegularExpression(pattern: "<!--[\\s\\S]*?-->")
    private static let attrRe = try! NSRegularExpression(pattern: "([A-Za-z_:][A-Za-z0-9_.:-]*)\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')")
    private static let illegalXmlRe = try! NSRegularExpression(pattern: "[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]")
    private static let xmlEntityRe = try! NSRegularExpression(pattern: "&(?:#x([0-9a-fA-F]+)|#(\\d+)|(amp|lt|gt|quot|apos));")

    public static func parse(_ rawXml: String, maxItems: Int = 200) -> [OpmlFeedEntry] {
        let truncated = rawXml.utf8.count > maxOpmlBytes ? String(rawXml.prefix(maxOpmlBytes)) : rawXml
        let xml = commentRe.stringByReplacingMatches(in: truncated, range: NSRange(truncated.startIndex..., in: truncated), withTemplate: "")

        var out: [OpmlFeedEntry] = []
        var seen = Set<String>()
        var folderStack: [String] = []

        var i = xml.startIndex
        while i < xml.endIndex && out.count < maxItems {
            guard let lt = xml[i...].firstIndex(of: "<") else { break }
            // Scan quote-aware until matching `>`
            var j = xml.index(after: lt)
            var quote: Character? = nil
            while j < xml.endIndex {
                let ch = xml[j]
                if let q = quote {
                    if ch == q { quote = nil }
                } else if ch == "\"" || ch == "'" {
                    quote = ch
                } else if ch == ">" {
                    break
                }
                j = xml.index(after: j)
            }
            guard j < xml.endIndex else { break }
            let tag = String(xml[xml.index(after: lt)..<j]).trimmingCharacters(in: .whitespacesAndNewlines)
            i = xml.index(after: j)

            let lower = tag.lowercased()
            if lower.hasPrefix("/outline") {
                if !folderStack.isEmpty { folderStack.removeLast() }
                continue
            }
            guard lower.hasPrefix("outline") else { continue }
            // Ensure tag name is exactly `outline` (followed by whitespace, `/`, or end)
            if lower.count > 7 {
                let c7 = lower[lower.index(lower.startIndex, offsetBy: 7)]
                if !c7.isWhitespace && c7 != "/" { continue }
            }
            let selfClosing = tag.hasSuffix("/")
            let attrs = parseXmlAttributes(tag)
            if let rawUrl = attrs["xmlurl"]?.trimmingCharacters(in: .whitespacesAndNewlines), !rawUrl.isEmpty {
                let decodedUrl = decodeXmlEntities(rawUrl)
                if let cleanUrl = FeedDisplay.cleanPublicHttpUrl(decodedUrl), seen.insert(cleanUrl).inserted {
                    let rawTitle = (attrs["title"] ?? attrs["text"]).map(decodeXmlEntities)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    let fallback = URL(string: cleanUrl)?.host() ?? cleanUrl
                    let title = String((rawTitle.isEmpty ? fallback : rawTitle).prefix(120))
                    let folder = folderStack.last?.nilIfEmpty
                    let platform = detectFeedPlatform(url: cleanUrl, title: title)
                    out.append(OpmlFeedEntry(url: cleanUrl, title: title, folder: folder, platform: platform))
                }
            } else if !selfClosing {
                let label = (attrs["title"] ?? attrs["text"]).map(decodeXmlEntities)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let pushed = label.isEmpty ? (folderStack.last ?? "") : String(label.prefix(80))
                folderStack.append(pushed)
            }
        }
        return out
    }

    public static func build(title: String, feeds: [SpaceFeedItem]) -> String {
        let valid = feeds.filter { f in
            guard let u = f.url?.lowercased() else { return false }
            return u.hasPrefix("http://") || u.hasPrefix("https://")
        }
        let safeTitle = escapeXml(title.isEmpty ? "Notes Feeds" : title)
        var lines = [
            #"<?xml version="1.0" encoding="UTF-8"?>"#,
            #"<opml version="2.0">"#,
            "  <head>",
            "    <title>\(safeTitle)</title>",
            "  </head>",
            "  <body>",
            #"    <outline text="\#(safeTitle)" title="\#(safeTitle)">"#,
        ]
        for f in valid {
            guard let url = f.url else { continue }
            let t = escapeXml(f.title.isEmpty ? url : f.title)
            let u = escapeXml(url)
            lines.append(#"      <outline type="rss" text="\#(t)" title="\#(t)" xmlUrl="\#(u)" />"#)
        }
        lines.append("    </outline>")
        lines.append("  </body>")
        lines.append("</opml>")
        return lines.joined(separator: "\n") + "\n"
    }

    public static func detectFeedPlatform(url: String, title: String = "") -> String {
        let lower = url.lowercased()
        if lower.contains("ptt.cc/") { return "ptt" }
        if lower.contains("dcard.tw/") || lower.contains("/dcard/") { return "dcard" }
        if lower.contains("youtube.com/") || lower.contains("youtu.be/") { return "youtube" }
        if lower.contains("reddit.com/") { return "reddit" }
        if lower.contains("bsky.app/") { return "bluesky" }
        if lower.contains("instagram.com/") { return "instagram" }
        if lower.contains("threads.net/") || lower.contains("threads.com/") { return "threads" }
        if lower.contains("twitter.com/") || lower.contains("x.com/") { return "x" }
        if lower.contains("facebook.com/") { return "facebook" }
        if title.lowercased().hasPrefix("ptt ") { return "ptt" }
        return "rss"
    }

    private static func parseXmlAttributes(_ tag: String) -> [String: String] {
        var out: [String: String] = [:]
        let matches = attrRe.matches(in: tag, range: NSRange(tag.startIndex..., in: tag))
        for m in matches {
            guard let kr = Range(m.range(at: 1), in: tag) else { continue }
            let valRange = m.range(at: 2).location != NSNotFound ? m.range(at: 2) : m.range(at: 3)
            guard valRange.location != NSNotFound, let vr = Range(valRange, in: tag) else { continue }
            out[String(tag[kr]).lowercased()] = String(tag[vr])
        }
        return out
    }

    private static func decodeXmlEntities(_ raw: String) -> String {
        let ns = raw as NSString
        var out = ""
        var cursor = 0
        for m in xmlEntityRe.matches(in: raw, range: NSRange(location: 0, length: ns.length)) {
            if m.range.location > cursor {
                out += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
            }
            if m.range(at: 1).location != NSNotFound,
               let code = UInt32(ns.substring(with: m.range(at: 1)), radix: 16),
               let sc = UnicodeScalar(code) {
                out.append(Character(sc))
            } else if m.range(at: 2).location != NSNotFound,
                      let code = UInt32(ns.substring(with: m.range(at: 2)), radix: 10),
                      let sc = UnicodeScalar(code) {
                out.append(Character(sc))
            } else if m.range(at: 3).location != NSNotFound {
                switch ns.substring(with: m.range(at: 3)) {
                case "amp": out.append("&")
                case "lt": out.append("<")
                case "gt": out.append(">")
                case "quot": out.append("\"")
                case "apos": out.append("'")
                default: break
                }
            }
            cursor = m.range.location + m.range.length
        }
        if cursor < ns.length { out += ns.substring(from: cursor) }
        return out
    }

    private static func escapeXml(_ raw: String) -> String {
        let clean = illegalXmlRe.stringByReplacingMatches(in: raw, range: NSRange(raw.startIndex..., in: raw), withTemplate: "")
        return clean
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&apos;")
    }
}

// MARK: - Feed Digest Source-Key & Auto-Summarize Domain (`src/domain/feedDigest.ts`, `src/domain/feedAdaptive.ts`)

public enum FeedDigest {
    /// Minimum comments on a post before auto-summarizing comments on open.
    public static let autoSummarizeMinComments = 5
    /// Minimum plain-text characters on a post before auto-summarizing on open (manual click still works).
    public static let autoSummarizePostMinChars = 120

    static let supportedPlatforms: Set<String> = [
        "instagram", "threads", "x", "facebook", "youtube", "reddit", "bluesky", "mastodon", "ptt", "dcard", "rss", "web",
    ]
    private static let bareSocialPlatforms: Set<String> = ["instagram", "threads", "x", "facebook"]
    private static let pttBoardPathRe = try! NSRegularExpression(pattern: "/bbs/([A-Za-z0-9_.-]+)/", options: [.caseInsensitive])
    private static let redditSrcRe = try! NSRegularExpression(pattern: "^r/([A-Za-z0-9_]+)$", options: [.caseInsensitive])
    private static let redditUrlRe = try! NSRegularExpression(pattern: "/r/([A-Za-z0-9_]+)", options: [.caseInsensitive])
    private static let whitespaceRunRe = try! NSRegularExpression(pattern: "\\s+")
    private static let pttBoardCaseByLower: [String: String] = Dictionary(
        uniqueKeysWithValues: PttFeeds.boardPresets.map { ($0.board.lowercased(), $0.board) }
    )

    private static func collapseSpaces(_ s: String) -> String {
        whitespaceRunRe.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: " ")
    }

    /// Sanitizes a `sourceKey` for weight/stat maps and per-board automation filters.
    public static func normalizeSourceKey(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return "" }
        return String(collapseSpaces(trimmed).prefix(64))
    }

    /// How many boards can be chosen by name. The server keeps no more.
    public static let maxChosenSources = 40

    /// Sanitizes and deduplicates a list of normalized feed source/board keys (e.g. `ptt:stock`, `dcard:tech_job`).
    public static func sanitizeSourceKeyList(_ raw: [String]?, max maxItems: Int = maxChosenSources) -> [String] {
        guard let raw, !raw.isEmpty, maxItems > 0 else { return [] }
        var seen = Set<String>()
        var out: [String] = []
        for item in raw {
            let key = normalizeSourceKey(item)
            guard !key.isEmpty, seen.insert(key).inserted else { continue }
            out.append(key)
            if out.count >= maxItems { break }
        }
        return out
    }

    /// Canonical lowercase source/board key (`ptt:soft_job`, `dcard:tech_job`, `reddit:rust`, `rss:stratechery.com`, `instagram`).
    public static func feedSourceKey(_ feed: CardFeedSource?) -> String {
        guard let feed else { return "" }
        let rawPlatform = feed.platform.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let platform = supportedPlatforms.contains(rawPlatform) ? rawPlatform : "web"

        if platform == "ptt" {
            if let board = feed.pttBoard?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !board.isEmpty {
                return "ptt:\(board)"
            }
            if let url = feed.url,
               let m = pttBoardPathRe.firstMatch(in: url, range: NSRange(url.startIndex..., in: url)),
               let r = Range(m.range(at: 1), in: url) {
                return "ptt:\(url[r].lowercased())"
            }
            return "ptt"
        }

        if platform == "dcard" {
            let forum = feed.dcardForum.flatMap { DcardFeeds.normalizeForumAlias($0) }
                ?? DcardFeeds.parsePostURL(feed.url)?.forum
            if let forum, !forum.isEmpty { return "dcard:\(forum)" }
            return "dcard"
        }

        if platform == "reddit" {
            if let raw = feed.source?.trimmingCharacters(in: .whitespacesAndNewlines),
               let m = redditSrcRe.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)),
               let r = Range(m.range(at: 1), in: raw) {
                return "reddit:\(raw[r].lowercased())"
            }
            if let url = feed.url,
               let m = redditUrlRe.firstMatch(in: url, range: NSRange(url.startIndex..., in: url)),
               let r = Range(m.range(at: 1), in: url) {
                return "reddit:\(url[r].lowercased())"
            }
            return "reddit"
        }

        if bareSocialPlatforms.contains(platform) {
            return platform
        }

        if let rawUrl = feed.url?.trimmingCharacters(in: .whitespacesAndNewlines),
           let u = URL(string: rawUrl),
           let rawHost = u.host(), !rawHost.isEmpty {
            let lowerHost = rawHost.lowercased()
            let host = lowerHost.hasPrefix("www.") ? String(lowerHost.dropFirst(4)) : lowerHost
            if !host.isEmpty {
                return "\(platform):\(String(host.prefix(48)))"
            }
        }

        let src = String(collapseSpaces((feed.source ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()).prefix(48))
        return src.isEmpty ? platform : "\(platform):\(src)"
    }

    /// Maps a subscribed Space Feed item (PTT RSS, Dcard RSSHub, generic RSS, or push bridge) to its canonical normalized source key.
    public static func spaceFeedSourceKey(_ feed: SpaceFeedItem) -> String {
        spaceFeedSourceKey(kind: feed.kind, platform: feed.platform, title: feed.title, url: feed.url)
    }

    public static func spaceFeedSourceKey(kind: String, platform: String, title: String, url: String?) -> String {
        let lowerPlatform = platform.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if kind == "rss", let url = url?.trimmingCharacters(in: .whitespacesAndNewlines), !url.isEmpty {
            if let board = PttFeeds.parseBoardURL(url) {
                return "ptt:\(board.lowercased())"
            }
            if lowerPlatform == "dcard", let forum = DcardFeeds.parseRssHubForum(url: url, title: title) {
                return "dcard:\(forum.lowercased())"
            }
            return feedSourceKey(CardFeedSource(platform: lowerPlatform, source: title, url: url))
        }
        if lowerPlatform == "ptt" { return "ptt" }
        if lowerPlatform == "dcard" {
            if let forum = DcardFeeds.parseRssHubForum(url: url, title: title) {
                return "dcard:\(forum.lowercased())"
            }
            return "dcard"
        }
        return feedSourceKey(CardFeedSource(platform: lowerPlatform, source: title))
    }

    /// Formats a canonical sourceKey into a concise user-facing label (`ptt:soft_job` -> `PTT Soft_Job`, `dcard:tech_job` -> `Dcard 科技業`).
    public static func formatSourceKeyLabel(_ key: String) -> String {
        let k = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !k.isEmpty else { return "" }
        if k.hasPrefix("ptt:") {
            let board = String(k.dropFirst(4))
            return "PTT \(pttBoardCaseByLower[board.lowercased()] ?? board)"
        }
        if k.hasPrefix("dcard:") {
            let alias = String(k.dropFirst(6))
            let display = DcardFeeds.forumDisplayName(alias: alias)
            return "Dcard \(display.isEmpty ? alias : display)"
        }
        if k == "dcard" { return "Dcard" }
        if k.hasPrefix("reddit:") { return "r/\(k.dropFirst(7))" }
        if k.hasPrefix("rss:") || k.hasPrefix("web:") {
            if let colon = k.firstIndex(of: ":") {
                return String(k[k.index(after: colon)...])
            }
        }
        if k.hasPrefix("youtube:") { return "YouTube · \(k.dropFirst(8))" }
        if k == "x" { return "X" }
        if k == "ptt" { return "PTT" }
        return k.prefix(1).uppercased() + k.dropFirst()
    }

    /// Returns true when `feed` matches a user's optional per-board source filter (`nil` or empty = all boards).
    /// Bare platform keys (e.g. `ptt`, `dcard` from push bridges) match any board on that platform.
    public static func matchesAutoSourceFilter(_ feed: CardFeedSource?, selectedSources: [String]?) -> Bool {
        guard let selectedSources, !selectedSources.isEmpty else { return true }
        let key = feedSourceKey(feed)
        guard !key.isEmpty else { return false }
        let normalizedSelected = Set(selectedSources.map(normalizeSourceKey).filter { !$0.isEmpty })
        if normalizedSelected.contains(key) { return true }
        if let sep = key.firstIndex(of: ":"), sep > key.startIndex {
            return normalizedSelected.contains(String(key[..<sep]))
        }
        return false
    }

    /// Returns true when a post should automatically summarize itself on open according to user preferences.
    public static func shouldAutoSummarizePost(
        autoSummarizePosts: Bool?,
        autoSummarizePostSources: [String]?,
        feed: CardFeedSource?,
        textLength: Int
    ) -> Bool {
        guard autoSummarizePosts == true, textLength >= autoSummarizePostMinChars else { return false }
        return matchesAutoSourceFilter(feed, selectedSources: autoSummarizePostSources)
    }

    public static func shouldAutoSummarizePost(
        profile: FeedTasteProfile?,
        feed: CardFeedSource?,
        textLength: Int
    ) -> Bool {
        shouldAutoSummarizePost(
            autoSummarizePosts: profile?.autoSummarizePosts,
            autoSummarizePostSources: profile?.autoSummarizePostSources,
            feed: feed,
            textLength: textLength
        )
    }

    /// Returns true when a post should automatically summarize comments on open according to user preferences.
    public static func shouldAutoSummarizeComments(
        autoSummarizeComments: Bool?,
        autoSummarizeSources: [String]?,
        feed: CardFeedSource?,
        commentCount: Int
    ) -> Bool {
        guard autoSummarizeComments == true, commentCount >= autoSummarizeMinComments else { return false }
        return matchesAutoSourceFilter(feed, selectedSources: autoSummarizeSources)
    }

    public static func shouldAutoSummarizeComments(
        profile: FeedTasteProfile?,
        feed: CardFeedSource?,
        commentCount: Int
    ) -> Bool {
        shouldAutoSummarizeComments(
            autoSummarizeComments: profile?.autoSummarizeComments,
            autoSummarizeSources: profile?.autoSummarizeSources,
            feed: feed,
            commentCount: commentCount
        )
    }

    /// Returns true when a specific normalized board/source key is covered by an `(enabled, selectedSources)` automation pair.
    public static func isSourceAutoSummarizeEnabled(
        enabled: Bool?,
        selectedSources: [String]?,
        sourceKey: String
    ) -> Bool {
        guard enabled == true else { return false }
        let norm = normalizeSourceKey(sourceKey)
        guard !norm.isEmpty else { return false }
        guard let selectedSources, !selectedSources.isEmpty else { return true }
        let normalizedSelected = Set(selectedSources.map(normalizeSourceKey).filter { !$0.isEmpty })
        if normalizedSelected.contains(norm) { return true }
        if let sep = norm.firstIndex(of: ":"), sep > norm.startIndex {
            return normalizedSelected.contains(String(norm[..<sep]))
        }
        return false
    }

    /// Pure toggle helper for turning a single board/source ON or OFF in an `(enabled, selectedSources)` pair
    /// (where `enabled && selectedSources.isEmpty` means "All boards").
    public static func togglePerBoardAutoSummarize(
        enabled: Bool?,
        selectedSources: [String]?,
        allKnownKeys: [String],
        rawBoardKey: String,
        nextOn: Bool
    ) -> (enabled: Bool, sources: [String]) {
        let boardKey = normalizeSourceKey(rawBoardKey)
        let currentSources = sanitizeSourceKeyList(selectedSources)
        guard !boardKey.isEmpty else { return (enabled == true, currentSources) }

        if nextOn {
            if enabled != true {
                return (true, [boardKey])
            }
            if currentSources.isEmpty {
                return (true, [])
            }
            return (true, sanitizeSourceKeyList(currentSources + [boardKey]))
        }

        // Turning OFF:
        guard enabled == true else { return (false, []) }
        let barePlatform: String = {
            if let sep = boardKey.firstIndex(of: ":"), sep > boardKey.startIndex {
                return String(boardKey[..<sep])
            }
            return ""
        }()
        // More than can be chosen, so that leaving `boardKey` out makes room for one past them.
        let known = sanitizeSourceKeyList(allKnownKeys, max: 200)
        if currentSources.isEmpty {
            let remaining = sanitizeSourceKeyList(known.filter { $0 != boardKey && (barePlatform.isEmpty || $0 != barePlatform) })
            if remaining.isEmpty { return (false, []) }
            return (true, remaining)
        }
        var expanded: [String] = []
        for key in currentSources {
            if key == boardKey { continue }
            if !barePlatform.isEmpty && key == barePlatform {
                let prefix = "\(barePlatform):"
                for sibling in known where sibling.hasPrefix(prefix) && sibling != boardKey {
                    expanded.append(sibling)
                }
                continue
            }
            expanded.append(key)
        }
        let remaining = sanitizeSourceKeyList(expanded)
        if remaining.isEmpty { return (false, []) }
        return (true, remaining)
    }

    /// Applies `togglePerBoardAutoSummarize` across a batch of boards in one space, preserving empty/other-space boards
    /// from `allKnownKeys` whenever a wildcard (`enabled == true && selectedSources.isEmpty`) expands.
    public static func toggleBatchAutoSummarize(
        enabled: Bool?,
        selectedSources: [String]?,
        allKnownKeys: [String],
        rawTargetKeys: [String],
        nextOn: Bool
    ) -> (enabled: Bool, sources: [String]) {
        let targets = sanitizeSourceKeyList(rawTargetKeys, max: rawTargetKeys.count)
        if nextOn {
            // Too many to choose by name, but it's every board there is, which is kept as "all boards".
            let chosen = (enabled == true ? sanitizeSourceKeyList(selectedSources) : []) + targets
            if Set(chosen).count > maxChosenSources,
               allKnownKeys.allSatisfy({ isSourceAutoSummarizeEnabled(enabled: true, selectedSources: chosen, sourceKey: $0) }) {
                return (true, [])
            }
        }
        // Only so many are kept, so those turned off are left out before that: they'd take the places of boards elsewhere.
        let known = nextOn ? allKnownKeys : allKnownKeys.filter { !targets.contains(normalizeSourceKey($0)) }
        var state = (enabled: enabled == true, sources: sanitizeSourceKeyList(selectedSources))
        for key in targets {
            state = togglePerBoardAutoSummarize(
                enabled: state.enabled,
                selectedSources: state.sources,
                allKnownKeys: known,
                rawBoardKey: key,
                nextOn: nextOn
            )
        }
        return state
    }

    /// What to say when boards were turned on and nothing came of it, as no more can be chosen by name.
    public static let noMoreSources = "Only \(maxChosenSources) boards can be chosen. Turn some off first."

    /// Whether turning boards on, from `before` to `after`, did nothing for want of room.
    public static func noRoomForSources(before: (enabled: Bool?, sources: [String]?), after: (enabled: Bool, sources: [String])) -> Bool {
        before.enabled == true && after.sources.count >= maxChosenSources && after.sources == (before.sources ?? [])
    }

    /// Whether a canonical source/board key supports AI comment summaries (PTT & Dcard).
    public static func sourceKeySupportsComments(_ sourceKey: String) -> Bool {
        let norm = normalizeSourceKey(sourceKey)
        return norm == "ptt" || norm.hasPrefix("ptt:") || norm == "dcard" || norm.hasPrefix("dcard:")
    }

    // MARK: - Sensitive Boards Filter (`src/domain/chatSettings.ts`)

    public static let maxSensitiveSources = Vault.FeedSettings.maxSensitiveSources

    public static func normalizeSensitiveSources(_ raw: [String]?) -> [String] {
        sanitizeSourceKeyList(raw, max: maxSensitiveSources)
    }

    public static func toggleSensitiveSource(_ current: [String]?, sourceKey: String) -> [String] {
        let norm = normalizeSourceKey(sourceKey)
        let list = normalizeSensitiveSources(current)
        guard !norm.isEmpty else { return list }
        if list.contains(norm) {
            return list.filter { $0 != norm }
        }
        return normalizeSensitiveSources(list + [norm])
    }

    /// Exact match or bare-platform prefix match (e.g. `"dcard"` marks every `"dcard:*"` board sensitive).
    public static func isFeedSourceKeySensitive(_ sourceKey: String?, settings: Vault.FeedSettings?) -> Bool {
        guard let sourceKey, let rawList = settings?.sensitiveSources, !rawList.isEmpty else { return false }
        let key = normalizeSourceKey(sourceKey)
        guard !key.isEmpty else { return false }
        let barePlatform: String
        if let sep = key.firstIndex(of: ":"), sep > key.startIndex {
            barePlatform = String(key[..<sep])
        } else {
            barePlatform = ""
        }
        for entry in rawList {
            let norm = normalizeSourceKey(entry)
            if norm == key || (!barePlatform.isEmpty && norm == barePlatform) {
                return true
            }
        }
        return false
    }

    public static func isFeedCardSensitive(_ feed: CardFeedSource?, settings: Vault.FeedSettings?) -> Bool {
        guard let feed, let list = settings?.sensitiveSources, !list.isEmpty else { return false }
        return isFeedSourceKeySensitive(feedSourceKey(feed), settings: settings)
    }

    // MARK: - Zero-AI Engagement, Kind, Topics & Ranking (`src/domain/feedAdaptive.ts`, `src/domain/feedDigest.ts`)

    private static let discussionTitleRe = try! NSRegularExpression(
        pattern: "^\\[(?:問卦|請益|討論|閒聊|問題|求救|發問)\\]|(?:請問|請益|怎麼選|求推薦|有沒有.+卦)"
    )
    private static let youtubeUrlRe = try! NSRegularExpression(
        pattern: "(?:https?://)?(?:www\\.|m\\.)?(?:youtube\\.com/(?:watch\\?v=|shorts/)|youtu\\.be/)",
        options: [.caseInsensitive]
    )
    private static let digitsOnlyRe = try! NSRegularExpression(pattern: "^\\d+$")
    private static let booLabelRe = try! NSRegularExpression(pattern: "^X(\\d|X)$", options: [.caseInsensitive])
    private static let feedPreviewHalfLifeMs: Double = 18 * 3_600_000
    private static let forYouHalfLifeMs: Double = 24 * 3_600_000

    /// A topic as it's shown: a plain lowercase word gets a capital, "AI" and 美食 stay as they are.
    public static func normalizeFeedLabel(_ raw: String) -> String {
        let clean = collapseSpaces(
            raw.trimmingCharacters(in: .whitespacesAndNewlines).replacing(#/^#+/#, with: "")
        ).utf16Prefix(32)
        guard clean.utf8.allSatisfy({ $0 < 0x80 }), !clean.contains(where: \.isUppercase) else { return clean }
        return clean.replacing(#/\b[a-z]/#) { $0.output.uppercased() }
    }

    public static func feedLabelKey(_ raw: String) -> String {
        collapseSpaces(raw.trimmingCharacters(in: .whitespacesAndNewlines).replacing(#/^#+/#, with: "")).utf16Prefix(32).lowercased()
    }

    /// Comparable engagement score across PTT & Dcard, or `nil` when the source reports no engagement metrics.
    public static func computeRawEngagement(_ feed: CardFeedSource?) -> Double? {
        guard let feed else { return nil }
        if feed.platform.lowercased() == "dcard" {
            let hasLikes = feed.dcardLikeCount != nil
            let hasComments = feed.dcardCommentCount != nil
            let hasCollections = feed.dcardCollectionCount != nil
            let hasImpressions = (feed.dcardImpressions ?? 0) >= 5_000
            guard hasLikes || hasComments || hasCollections || hasImpressions else { return nil }
            let likes = Double(max(0, feed.dcardLikeCount ?? 0))
            let comments = Double(max(0, feed.dcardCommentCount ?? 0))
            let collections = Double(max(0, feed.dcardCollectionCount ?? 0))
            let impressionBonus: Double
            if let imp = feed.dcardImpressions, imp >= 5_000 {
                impressionBonus = min(95.0, max(0.0, log10(Double(imp) / 5_000.0) * 32.0))
            } else {
                impressionBonus = 0
            }
            return max(0.0, likes * 0.6 + comments * 0.9 + collections * 1.1 + impressionBonus)
        }
        let hasPush = feed.pttPushScore != nil
        let hasComments = feed.pttCommentCount != nil
        let label = (feed.pttPushLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard hasPush || hasComments || !label.isEmpty else { return nil }
        var push = hasPush ? Double(feed.pttPushScore!) : 0.0
        if !hasPush && !label.isEmpty {
            if label == "爆" {
                push = 100
            } else if digitsOnlyRe.firstMatch(in: label, range: NSRange(label.startIndex..., in: label)) != nil,
                      let n = Double(label) {
                push = n
            } else if booLabelRe.firstMatch(in: label, range: NSRange(label.startIndex..., in: label)) != nil {
                if label.uppercased() == "XX" {
                    push = -100
                } else if let second = label.dropFirst().first, let digit = Int(String(second)) {
                    push = Double(-digit * 10)
                }
            } else if !hasComments {
                return nil
            }
        }
        let comments = hasComments ? Double(max(0, feed.pttCommentCount!)) : max(0.0, push)
        if push <= -10 { return push }
        return max(0.0, push * 0.75 + comments * 0.45)
    }

    /// Time-decayed engagement velocity matching `src/domain/feedAdaptive.ts`.
    public static func computePostVelocity(engagement: Double, ageMs: Double) -> Double {
        guard engagement.isFinite, ageMs.isFinite else { return 0 }
        let ageHours = max(0.0, ageMs) / 3_600_000.0
        let denom = pow(ageHours + 2.0, 1.45)
        if engagement < 0 { return engagement / denom }
        return (engagement + 1.0) / denom
    }

    /// Deterministic zero-AI content kind inference (`"visual"`, `"deep-dive"`, `"opinion"`, or `nil`).
    public static func inferDeterministicFeedKind(_ card: Card) -> String? {
        guard let feed = card.feed else { return nil }
        let text = Doc.plainText(card.content)
        if !feed.images.isEmpty
            || !Doc.photoIds(card.content).isEmpty
            || !ShortMediaLink.extractFromCard(card, limit: 1).isEmpty
            || youtubeUrlRe.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil {
            return "visual"
        }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).count >= 700 {
            return "deep-dive"
        }
        if (feed.dcardCommentCount ?? feed.pttCommentCount ?? 0) >= 15
            || discussionTitleRe.firstMatch(in: card.title, range: NSRange(card.title.startIndex..., in: card.title)) != nil {
            return "opinion"
        }
        return nil
    }

    /// Fallback labels extracted from native Dcard `#topics` (normalized, deduplicated, capped at 6).
    public static func inferDeterministicFeedLabels(_ card: Card) -> [String] {
        guard let topics = card.feed?.dcardTopics, !topics.isEmpty else { return [] }
        var seen = Set<String>()
        var out: [String] = []
        for raw in topics {
            let label = normalizeFeedLabel(raw)
            let key = label.lowercased()
            guard !label.isEmpty, seen.insert(key).inserted else { continue }
            out.append(label)
            if out.count >= 6 { break }
        }
        return out
    }

    /// Merged AI + zero-AI deterministic signals used for scoring and ranking.
    public static func effectiveFeedCardSignals(card: Card, ai: FeedCardAi?) -> (labels: [String], kind: String?, entities: [String]) {
        let labels = (ai?.labels.isEmpty == false) ? ai!.labels : inferDeterministicFeedLabels(card)
        let kind: String? = {
            if let k = ai?.kind, !k.isEmpty { return k }
            return inferDeterministicFeedKind(card)
        }()
        let entities = ai?.entities ?? []
        return (labels, kind, entities)
    }

    public static func hasVisualFeedMedia(card: Card, ai: FeedCardAi? = nil) -> Bool {
        if let feed = card.feed, !feed.images.isEmpty { return true }
        if !Doc.photoIds(card.content).isEmpty { return true }
        if !ShortMediaLink.extractFromCard(card, limit: 1).isEmpty { return true }
        return ai?.kind == "visual"
    }

    /// Preview score for Feed Space sidebar top-post selection (`scoreFeedPreviewCard` in `src/domain/chatFolders.ts`).
    public static func scoreFeedPreviewCard(_ card: Card, nowMs: Int64) -> Double {
        let ageMs = Double(max(0, nowMs - card.createdAt))
        var score = 28.0 * pow(0.5, ageMs / feedPreviewHalfLifeMs)
        if (card.pinnedAt ?? 0) > 0 { score += 10.0 }
        if let rawEng = computeRawEngagement(card.feed) {
            let vel = computePostVelocity(engagement: rawEng, ageMs: ageMs)
            score += min(26.0, log1p(max(0.0, vel)) * 7.0)
        }
        return score
    }

    /// Selects the sidebar preview card for a Feed Space (`pickTopFeedCard` in `src/domain/chatFolders.ts`):
    /// excludes view-once, service notes, sensitive posts, and muted posts; prefers unread; uses `defaultMode == "latest"`
    /// for newest-first or `rememberedTopId` / highest `scoreFeedPreviewCard` for For You.
    public static func pickTopFeedPreviewCard(
        cards: [Card],
        vault: Vault,
        vaultById: [String: Vault],
        nowMs: Int64,
        readFeedIds: Set<String> = [],
        rememberedTopId: String? = nil
    ) -> (card: Card?, onlySensitiveHidden: Bool) {
        let settings = vault.chat?.feed
        var nonSensitive: [Card] = []
        var sawSensitive = false
        for card in cards {
            guard !card.viewOnce, !card.isService else { continue }
            let homeSettings = vaultById[card.vaultId]?.chat?.feed
            if isFeedCardSensitive(card.feed, settings: settings)
                || (card.vaultId != vault.id && isFeedCardSensitive(card.feed, settings: homeSettings)) {
                sawSensitive = true
                continue
            }
            if let settings,
               FeedDisplay.feedMuteReason(
                   feed: card.feed,
                   textHaystack: "\(card.title) \(String(Doc.plainText(card.content).prefix(240)))",
                   settings: settings
               ) != nil {
                continue
            }
            nonSensitive.append(card)
        }
        guard !nonSensitive.isEmpty else {
            return (nil, sawSensitive)
        }
        let unreadPool = readFeedIds.isEmpty ? nonSensitive : nonSensitive.filter { !readFeedIds.contains($0.id) }
        let pool = unreadPool.isEmpty ? nonSensitive : unreadPool
        if settings?.defaultMode == "latest" {
            let newest = pool.max { a, b in
                a.createdAt != b.createdAt ? a.createdAt < b.createdAt : a.id < b.id
            }
            return (newest, false)
        }
        if let rememberedTopId, let match = pool.first(where: { $0.id == rememberedTopId }) {
            return (match, false)
        }
        let best = pool.max { a, b in
            let sa = scoreFeedPreviewCard(a, nowMs: nowMs)
            let sb = scoreFeedPreviewCard(b, nowMs: nowMs)
            if sa != sb { return sa < sb }
            return a.createdAt != b.createdAt ? a.createdAt < b.createdAt : a.id < b.id
        }
        return (best, false)
    }

    /// Zero-AI + optional taste/AI For You score (`scoreFeedCard` in `src/domain/feedDigest.ts`),
    /// incorporating smooth Dcard impressions reach boost, deterministic kind, and Dcard `#topics` fallback labels.
    public static func scoreForYouCard(
        card: Card,
        ai: FeedCardAi?,
        profile: FeedTasteProfile?,
        vote: Int,
        nowMs: Int64
    ) -> Double {
        let ageMs = Double(max(0, nowMs - card.createdAt))
        var score = 26.0 * pow(0.5, ageMs / forYouHalfLifeMs)
        if (card.pinnedAt ?? 0) > 0 { score += 12.0 }
        if let ai, ai.quality > 0 {
            score += Double(ai.quality - 3) * 7.0
        }
        if let rawEng = computeRawEngagement(card.feed) {
            let vel = computePostVelocity(engagement: rawEng, ageMs: ageMs)
            if rawEng < 0 {
                score += max(-12.0, vel * 3.0)
            } else {
                score += min(24.0, log1p(vel) * 6.5)
            }
        }
        let signals = effectiveFeedCardSignals(card: card, ai: ai)
        if let profile {
            let srcKey = feedSourceKey(card.feed)
            if !srcKey.isEmpty {
                let expSrc = profile.sourceWeights?[srcKey] ?? 0
                score += expSrc * 6.0
                if let stat = profile.sourceStats?[srcKey], (stat.a + stat.b) > 0 {
                    score += ((stat.a / (stat.a + stat.b)) - 0.5) * 14.0
                }
            }
            if let kind = signals.kind {
                score += (profile.kindWeights[kind] ?? 0) * 5.0
                score += (profile.learnedKinds[kind] ?? 0) * 3.0
            }
            if !signals.labels.isEmpty {
                var labelBoost = 0.0
                for rawLabel in signals.labels {
                    let key = feedLabelKey(rawLabel)
                    let exp = profile.labelWeights[key] ?? profile.labelWeights[rawLabel] ?? 0
                    let lrn = profile.learnedLabels[key] ?? profile.learnedLabels[rawLabel] ?? 0
                    labelBoost += exp * 4.5 + lrn * 2.5
                }
                score += min(22.0, max(-18.0, labelBoost))
            }
            if let author = card.feed?.author?.trimmingCharacters(in: .whitespacesAndNewlines), !author.isEmpty {
                let authorKey = author.lowercased()
                let exp = profile.authorWeights[authorKey] ?? profile.authorWeights[author] ?? 0
                let lrn = profile.learnedAuthors[authorKey] ?? profile.learnedAuthors[author] ?? 0
                score += exp * 5.0 + lrn * 3.0
            }
            let prompt = profile.interestPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
            if !prompt.isEmpty {
                let haystack = ([card.title] + signals.labels + signals.entities).joined(separator: " ").lowercased()
                let terms = prompt.lowercased().split { $0.isWhitespace || $0 == "," || $0 == "、" }.filter { $0.count >= 2 }
                let matches = terms.filter { haystack.contains($0) }.count
                if matches > 0 { score += min(16.0, Double(matches) * 5.0) }
            }
        }
        if vote > 0 { score += 10.0 }
        else if vote < 0 { score -= 24.0 }
        return score
    }

    // MARK: - Per-Space AI Summary Language Resolution (`src/domain/feedDigest.ts`, `src/domain/translatePieces.ts`)

    public static let summaryLangAuto = "auto"

    private static let validFeedLangRe = try! NSRegularExpression(pattern: "^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,4}$")
    private static let stripUrlRe = try! NSRegularExpression(pattern: "https?://\\S+", options: [.caseInsensitive])
    private static let traditionalOnlyHan: Set<Character> = Set(
        "這為說時會來國學對點體經發現車門開問關無與從實進還後裡給讓應當網電廣臺灣機過動買賣話讀寫記聽見長萬兩書專區討論報聞標題圖連結評覆網轉關薦遊電樂資價漲業個們麼沒產數據設計華軟樣種場總認變聯際運億錢"
    )
    private static let simplifiedOnlyHan: Set<Character> = Set(
        "这为说时会来国学对点体经发现车门开问关无与从实进还后里给让应当网电广台湾机过动买卖话读写记听见长万两书专区讨论报闻标题图连结评复转荐游乐资价涨业个们么没产数据设计华软样种场总认变联际运亿钱"
    )

    /// Canonicalizes a Feed AI summary language tag (`"auto"`, `"zh-Hant"`, `"zh-Hans"`, or primary BCP-47 tag; `""` if empty/invalid).
    public static func canonicalFeedLang(_ raw: String?) -> String {
        guard let raw else { return "" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "_", with: "-")
        guard !trimmed.isEmpty, trimmed.count <= 35 else { return "" }
        if trimmed.lowercased() == summaryLangAuto { return summaryLangAuto }
        let parts = trimmed.split(separator: "-", omittingEmptySubsequences: false).map(String.init)
        guard let first = parts.first else { return "" }
        let normalizedTag = ([first.lowercased()] + parts.dropFirst()).joined(separator: "-")
        guard validFeedLangRe.firstMatch(in: normalizedTag, range: NSRange(normalizedTag.startIndex..., in: normalizedTag)) != nil else {
            return ""
        }
        let lowerParts = parts.map { $0.lowercased() }
        if lowerParts[0] == "zh" {
            if lowerParts.contains("hant") || lowerParts.contains("tw") || lowerParts.contains("hk") || lowerParts.contains("mo") {
                return "zh-Hant"
            }
            return "zh-Hans"
        }
        return lowerParts[0]
    }

    /// Lightweight deterministic platform/script detector matching `detectFeedPostLang` in `src/domain/feedDigest.ts`.
    public static func detectFeedPostLang(
        platform: String? = nil,
        title: String? = nil,
        text: String? = nil,
        url: String? = nil,
        browserLang: String? = nil
    ) -> String? {
        let lowerPlatform = (platform ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowerPlatform == "ptt" || lowerPlatform == "dcard" { return "zh-Hant" }
        let rawSample = "\(title ?? "") \(String((text ?? "").prefix(600)))"
        let sample = stripUrlRe.stringByReplacingMatches(
            in: rawSample,
            range: NSRange(rawSample.startIndex..., in: rawSample),
            withTemplate: " "
        )
        var kana = 0
        var hangul = 0
        var han = 0
        var trad = 0
        var simp = 0
        for ch in sample {
            guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { continue }
            let code = scalar.value
            if (code >= 0x3040 && code <= 0x309F) || (code >= 0x30A0 && code <= 0x30FF) {
                kana += 1
            } else if code >= 0xAC00 && code <= 0xD7AF {
                hangul += 1
            } else if code >= 0x4E00 && code <= 0x9FFF {
                han += 1
                let isT = traditionalOnlyHan.contains(ch)
                let isS = simplifiedOnlyHan.contains(ch)
                if isT && !isS { trad += 1 }
                else if isS && !isT { simp += 1 }
            }
        }
        if kana >= 3 { return "ja" }
        if hangul >= 3 { return "ko" }
        if han >= 4 {
            if simp > trad { return "zh-Hans" }
            if trad > simp { return "zh-Hant" }
            if let url, let parsed = URL(string: url), let host = parsed.host()?.lowercased() {
                if host.hasSuffix(".cn") { return "zh-Hans" }
                if host.hasSuffix(".tw") || host.hasSuffix(".hk") || host.hasSuffix(".mo") { return "zh-Hant" }
            }
            if canonicalFeedLang(browserLang) == "zh-Hans" { return "zh-Hans" }
            return "zh-Hant"
        }
        return nil
    }

    /// Resolves the canonical BCP-47 target language for summarizing a single feed post:
    /// 1. Explicit per-space `summaryLang` wins.
    /// 2. Per-space `"auto"` matches the post's language/script (bypassing `profileLang`).
    /// 3. Account-level `profileLang` applies when the space has no override.
    /// 4. Smart auto fallback (PTT/Dcard -> `zh-Hant`, CJK detection, browser/device lang, fallback `en`).
    public static func resolveFeedCardSummaryLang(
        spaceSummaryLang: String? = nil,
        profileLang: String? = nil,
        browserLang: String? = nil,
        platform: String? = nil,
        title: String? = nil,
        text: String? = nil,
        url: String? = nil,
        fallback: String = "en"
    ) -> String {
        let fb = {
            let c = canonicalFeedLang(fallback)
            return (!c.isEmpty && c != summaryLangAuto) ? c : "en"
        }()
        let spaceLang = canonicalFeedLang(spaceSummaryLang)
        if !spaceLang.isEmpty && spaceLang != summaryLangAuto { return spaceLang }

        let browser = canonicalFeedLang(browserLang)
        let browserExplicit = (!browser.isEmpty && browser != summaryLangAuto) ? browser : ""

        if spaceLang == summaryLangAuto {
            return detectFeedPostLang(platform: platform, title: title, text: text, url: url, browserLang: browserExplicit)
                ?? (browserExplicit.isEmpty ? fb : browserExplicit)
        }

        let profLang = canonicalFeedLang(profileLang)
        if !profLang.isEmpty && profLang != summaryLangAuto { return profLang }

        return detectFeedPostLang(platform: platform, title: title, text: text, url: url, browserLang: browserExplicit)
            ?? (browserExplicit.isEmpty ? fb : browserExplicit)
    }

    /// Resolves a Feed Space's default summary language for Space-level briefings, Ask My Feed, cache keying, and settings UI.
    public static func resolveFeedSpaceDefaultLang(
        spaceSummaryLang: String? = nil,
        profileLang: String? = nil,
        browserLang: String? = nil,
        platforms: [String] = [],
        fallback: String = "en"
    ) -> String {
        let fb = {
            let c = canonicalFeedLang(fallback)
            return (!c.isEmpty && c != summaryLangAuto) ? c : "en"
        }()
        let spaceLang = canonicalFeedLang(spaceSummaryLang)
        if !spaceLang.isEmpty && spaceLang != summaryLangAuto { return spaceLang }

        if spaceLang != summaryLangAuto {
            let profLang = canonicalFeedLang(profileLang)
            if !profLang.isEmpty && profLang != summaryLangAuto { return profLang }
        }

        let cleanPlatforms = platforms.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        if !cleanPlatforms.isEmpty && cleanPlatforms.allSatisfy({ $0 == "ptt" || $0 == "dcard" }) {
            return "zh-Hant"
        }
        let browser = canonicalFeedLang(browserLang)
        if !browser.isEmpty && browser != summaryLangAuto { return browser }
        return fb
    }

    public static func feedLangDisplayName(_ code: String) -> String {
        let canon = canonicalFeedLang(code)
        if canon == summaryLangAuto { return "Match each post's language" }
        if let opt = TranslationCore.languages.first(where: { $0.code == canon }) {
            return opt.nativeLabel
        }
        return canon.isEmpty ? "Auto" : canon
    }

    /// Display label for an AI content-kind badge (`FEED_KIND_LABELS` in `src/domain/feedDigest.ts`).
    public static func kindLabel(_ kind: String) -> String? {
        switch kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "news": return "News"
        case "deep-dive": return "Deep dive"
        case "opinion": return "Opinion"
        case "launch": return "Launch"
        case "visual": return "Visual"
        case "personal": return "Personal"
        case "promo": return "Promo"
        default: return nil
        }
    }
}

/// Time-range filter for Feed Spaces and All Feeds (`FEED_TIME_OPTIONS` in `src/domain/feedDisplay.ts`).
public enum FeedTimeRange: String, Codable, Sendable, CaseIterable, Hashable {
    case all = "all"
    case h1 = "1h"
    case h3 = "3h"
    case h6 = "6h"
    case h12 = "12h"
    case h24 = "24h"
    case d3 = "3d"
    case d7 = "7d"

    public var label: String {
        switch self {
        case .all: "All time"
        case .h1: "Last 1h"
        case .h3: "Last 3h"
        case .h6: "Last 6h"
        case .h12: "Last 12h"
        case .h24: "Last 24h"
        case .d3: "Last 3 days"
        case .d7: "Last 7 days"
        }
    }

    public var shortLabel: String {
        switch self {
        case .all: "Time"
        case .h1: "1h"
        case .h3: "3h"
        case .h6: "6h"
        case .h12: "12h"
        case .h24: "24h"
        case .d3: "3d"
        case .d7: "7d"
        }
    }

    public var durationMs: Int64 {
        switch self {
        case .all: 0
        case .h1: 3_600_000
        case .h3: 3 * 3_600_000
        case .h6: 6 * 3_600_000
        case .h12: 12 * 3_600_000
        case .h24: 86_400_000
        case .d3: 3 * 86_400_000
        case .d7: 7 * 86_400_000
        }
    }

    public static func parse(_ raw: String?) -> FeedTimeRange {
        guard let raw else { return .all }
        return FeedTimeRange(rawValue: raw) ?? .all
    }
}
