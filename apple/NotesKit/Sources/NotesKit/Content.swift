import Foundation

/// The rest of the web app's `content.ts`: text from a body for bubbles and titles, links, files and checklists.
extension Doc {
    /// Wraps inline code in a bubble's lines, so it can be shown as code.
    public static let codeOpen = "\u{E000}"
    public static let codeClose = "\u{E001}"
    /// Wraps hidden text in a bubble's lines, so it can be shown under dots.
    public static let hideOpen = "\u{E002}"
    public static let hideClose = "\u{E003}"
    /// What hidden text stands as where it can't be hidden, like a title made from a note's first line.
    public static let hiddenMask = "•••"

    public enum Hidden: Sendable { case show, mark, mask }

    public typealias TitleOf = (_ id: String, _ label: String) -> String

    static func marks(_ node: JSONValue) -> [String] { node["marks"]?.arrayValue?.compactMap { $0["type"]?.stringValue } ?? [] }

    /// A block's text on one line, with card links as their titles.
    public static func inlineText(_ node: JSONValue, titleOf: TitleOf? = nil, markCode: Bool = false, hidden: Hidden = .show) -> String {
        switch node["type"]?.stringValue {
        case "text":
            let text = node["text"]?.stringValue ?? ""
            let isHidden = hidden != .show && !text.isEmpty && marks(node).contains("hidden")
            if isHidden && hidden == .mask { return hiddenMask }
            let shown = markCode && !text.isEmpty && marks(node).contains("code") ? codeOpen + text + codeClose : text
            return isHidden ? hideOpen + shown + hideClose : shown
        case "hardBreak": return "\n"
        case "cardLink":
            let label = node["attrs"]?["label"]?.stringValue ?? ""
            return titleOf?(node["attrs"]?["id"]?.stringValue ?? "", label) ?? label
        default:
            let text = (node["content"]?.arrayValue ?? []).map { inlineText($0, titleOf: titleOf, markCode: markCode, hidden: hidden) }.joined()
            switch hidden {
            case .mark: return text.replacingOccurrences(of: hideClose + hideOpen, with: "")
            case .mask: return text.replacingOccurrences(of: hiddenMask + hiddenMask, with: hiddenMask)
            case .show: return text
            }
        }
    }

    /// A run of a document's text: lines of plain text, or a code block, kept as typed.
    public enum PreviewPart: Sendable, Hashable {
        case text([String])
        case code(text: String, language: String?, prefix: String)
    }

    /// A document as runs of text lines, with list markers, and code blocks between them. Trailing empty lines go.
    /// `full` keeps photos, files and rules as lines of their own and marks quotes with "> ", for comparing versions.
    public static func previewParts(_ content: JSONValue, titleOf: TitleOf? = nil, full: Bool = false, markCode: Bool = false, hidden: Hidden = .show) -> [PreviewPart] {
        var parts: [PreviewPart] = []
        func line(_ text: String) {
            if case .text(var lines) = parts.last {
                lines.append(text)
                parts[parts.count - 1] = .text(lines)
            } else {
                parts.append(.text([text]))
            }
        }
        func block(_ node: JSONValue, _ prefix: String) {
            let children = node["content"]?.arrayValue ?? []
            switch node["type"]?.stringValue {
            case "bulletList", "orderedList":
                let start = Int(node["attrs"]?["start"]?.intValue ?? 1)
                for (i, item) in children.enumerated() {
                    let marker = node["type"]?.stringValue == "bulletList" ? "• " : "\(start + i). "
                    for (j, child) in (item["content"]?.arrayValue ?? []).enumerated() { block(child, j == 0 ? prefix + marker : prefix + "  ") }
                }
            case "taskList":
                for item in children {
                    let marker = item["attrs"]?["checked"]?.boolValue == true ? "☑ " : "☐ "
                    for (j, child) in (item["content"]?.arrayValue ?? []).enumerated() { block(child, j == 0 ? prefix + marker : prefix + "  ") }
                }
            case "blockquote":
                children.forEach { block($0, full ? prefix + "> " : prefix) }
            case "doc":
                children.forEach { block($0, prefix) }
            case "photo":
                if full {
                    let alt = node["attrs"]?["alt"]?.stringValue ?? ""
                    line("\(prefix)[Photo\(alt.isEmpty ? "" : ": \(alt)")]")
                }
            case "file":
                if full {
                    let mime = node["attrs"]?["mime"]?.stringValue ?? ""
                    let name = node["attrs"]?["name"]?.stringValue ?? ""
                    let kind = mime.hasPrefix("video/") ? "Video" : mime.hasPrefix("audio/") ? "Voice" : "File"
                    line("\(prefix)[\(kind): \(name.isEmpty ? "Untitled" : name)]")
                    if let t = node["attrs"]?["transcript"]?.stringValue, !t.isEmpty { line("\(prefix)“\(t)”") }
                }
            case "horizontalRule":
                if full { line("\(prefix)———") }
            case "codeBlock":
                let language = node["attrs"]?["language"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
                var text = inlineText(node)
                while text.hasSuffix("\n") { text.removeLast() }
                parts.append(.code(text: text, language: language, prefix: prefix))
            default:
                (prefix + inlineText(node, titleOf: titleOf, markCode: markCode, hidden: hidden)).components(separatedBy: "\n").forEach(line)
            }
        }
        block(content, "")
        while let last = parts.last {
            switch last {
            case .code(let text, _, _):
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return parts }
                parts.removeLast()
            case .text(var lines):
                while let l = lines.last, l.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeLast() }
                if !lines.isEmpty {
                    parts[parts.count - 1] = .text(lines)
                    return parts
                }
                parts.removeLast()
            }
        }
        return parts
    }

    /// A document as lines of text, with list markers; a code block's lines are lines too.
    public static func previewLines(_ content: JSONValue, titleOf: TitleOf? = nil, full: Bool = false, hidden: Hidden = .show) -> [String] {
        previewParts(content, titleOf: titleOf, full: full, hidden: hidden).flatMap { part -> [String] in
            switch part {
            case .text(let lines): return lines
            case .code(let text, _, let prefix):
                let blank = String(prefix.map { $0.isWhitespace ? $0 : " " })
                return text.components(separatedBy: "\n").enumerated().map { ($0.offset == 0 ? prefix : blank) + $0.element }
            }
        }
    }

    static let firstLineMax = 80

    static func shortened(_ line: String) -> String {
        line.count > firstLineMax ? String(line.prefix(firstLineMax - 1)).trimmingCharacters(in: .whitespaces) + "…" : line
    }

    static func stripMarker(_ line: String) -> String {
        line.replacing(/^(• |\d+\. )/, with: "").trimmingCharacters(in: .whitespaces)
    }

    /// The first line of text in the body, shortened to fit a title. Hidden words stay hidden.
    public static func firstLine(_ content: JSONValue) -> String {
        guard let line = previewLines(content, hidden: .mask).first(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }) else { return "" }
        return shortened(stripMarker(line))
    }

    // MARK: Links

    /// A web address in text. It stops before trailing punctuation.
    nonisolated(unsafe) static let urlInText = /\bhttps?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]}]/

    /// Text cut into plain runs and web addresses.
    public static func splitLinks(_ text: String) -> [(text: String, href: String?)] {
        var parts: [(String, String?)] = []
        var at = text.startIndex
        for m in text.matches(of: urlInText) {
            if m.range.lowerBound > at { parts.append((String(text[at..<m.range.lowerBound]), nil)) }
            parts.append((String(m.output), String(m.output)))
            at = m.range.upperBound
        }
        if at < text.endIndex || parts.isEmpty { parts.append((String(text[at...]), nil)) }
        return parts
    }

    static func inlineWithLinks(_ line: String) -> [JSONValue] {
        splitLinks(line).filter { !$0.text.isEmpty }.map { part in
            if let href = part.href { return ["type": "text", "text": .string(part.text), "marks": [["type": "link", "attrs": ["href": .string(href)]]]] }
            return ["type": "text", "text": .string(part.text)]
        }
    }

    /// A body made from typed text: one paragraph per line, with web addresses as links.
    public static func fromText(_ text: String) -> JSONValue {
        var t = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        while t.hasPrefix("\n") { t.removeFirst() }
        while t.hasSuffix("\n") { t.removeLast() }
        // As the web's box reads what's typed: "- " or "• " starts a bulleted list, "1. " a numbered one, "> " a quote
        // and "# " or "## " a heading; anything else is a paragraph.
        func paragraph(_ line: String) -> JSONValue {
            line.isEmpty ? ["type": "paragraph"] : ["type": "paragraph", "content": .array(inlineWithLinks(line))]
        }
        func item(_ line: String) -> JSONValue { ["type": "listItem", "content": [paragraph(line)]] }
        var blocks: [JSONValue] = []
        var bullets: [JSONValue] = [], numbers: [JSONValue] = [], quoted: [JSONValue] = []
        var start = 1
        func flush() {
            if !bullets.isEmpty { blocks.append(["type": "bulletList", "content": .array(bullets)]); bullets = [] }
            if !numbers.isEmpty { blocks.append(["type": "orderedList", "attrs": ["start": .int(Int64(start))], "content": .array(numbers)]); numbers = [] }
            if !quoted.isEmpty { blocks.append(["type": "blockquote", "content": .array(quoted)]); quoted = [] }
        }
        for line in t.components(separatedBy: "\n") {
            if let m = line.wholeMatch(of: /[-•*] (.*)/) {
                if bullets.isEmpty { flush() }
                bullets.append(item(String(m.1)))
            } else if let m = line.wholeMatch(of: /(\d{1,4})\. (.*)/) {
                if numbers.isEmpty { flush(); start = Int(m.1) ?? 1 }
                numbers.append(item(String(m.2)))
            } else if let m = line.wholeMatch(of: /> ?(.*)/) {
                if quoted.isEmpty { flush() }
                quoted.append(paragraph(String(m.1)))
            } else if let m = line.wholeMatch(of: /(#{1,3}) (.+)/) {
                flush()
                blocks.append(["type": "heading", "attrs": ["level": .int(Int64(m.1.count))], "content": .array(inlineWithLinks(String(m.2)))])
            } else {
                flush()
                blocks.append(paragraph(line))
            }
        }
        flush()
        return ["type": "doc", "content": .array(blocks)]
    }

    /// Web addresses in the body, from links and from addresses typed as plain text, each once and in order.
    public static func linkUrls(_ content: JSONValue) -> [String] {
        var urls: [String] = []
        walk(content) { n in
            guard n["type"]?.stringValue == "text" else { return }
            let href = n["marks"]?.arrayValue?.first { $0["type"]?.stringValue == "link" }?["attrs"]?["href"]?.stringValue
            if let href, href.lowercased().hasPrefix("http://") || href.lowercased().hasPrefix("https://") {
                if !urls.contains(href) { urls.append(href) }
            } else {
                for m in (n["text"]?.stringValue ?? "").matches(of: urlInText) where !urls.contains(String(m.output)) { urls.append(String(m.output)) }
            }
        }
        return urls
    }

    /// The site's name for display: "github.com" for "https://www.github.com/a/b".
    public static func siteName(_ url: String) -> String {
        guard let host = URL(string: url)?.host() else { return url }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    /// Whether a web address points straight at a picture, not at a page that has one.
    public static func isImageUrl(_ url: String) -> Bool {
        guard let path = URL(string: url)?.path() else { return false }
        return path.lowercased().wholeMatch(of: /.*\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg)/) != nil
    }

    /// A single pasted web picture address (or raster `data:image/` URI), trimmed, when that's all the text holds.
    public static func standaloneImageUrl(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("data:image/") {
            return lower.hasPrefix("data:image/svg") ? nil : trimmed
        }
        guard lower.hasPrefix("http://") || lower.hasPrefix("https://") else { return nil }
        guard let path = URL(string: trimmed)?.path().lowercased(), !path.hasSuffix(".svg"), isImageUrl(trimmed) else { return nil }
        return trimmed
    }

    /// Detects a single paste that inserted a standalone picture URL into `old` to produce `new`, returning the URL
    /// and the text with that pasted URL removed. Character-by-character typing never matches.
    public static func extractInsertedImageUrl(from old: String, to new: String) -> (url: String, restored: String)? {
        guard new.count > old.count else { return nil }
        let oldChars = Array(old)
        let newChars = Array(new)
        var prefix = 0
        while prefix < oldChars.count && prefix < newChars.count && oldChars[prefix] == newChars[prefix] { prefix += 1 }
        var suffix = 0
        while suffix < (oldChars.count - prefix) && suffix < (newChars.count - prefix)
            && oldChars[oldChars.count - 1 - suffix] == newChars[newChars.count - 1 - suffix] { suffix += 1 }
        let inserted = String(newChars[prefix..<(newChars.count - suffix)])
        guard inserted.count >= 12, let url = standaloneImageUrl(inserted) else { return nil }
        let restored = String(oldChars[0..<prefix]) + String(oldChars[(oldChars.count - suffix)...])
        return (url, restored)
    }

    /// Decodes a base64 `data:image/` URI (excluding SVG) into raw bytes.
    public static func decodeDataImage(_ url: String) -> Data? {
        let lower = url.lowercased()
        guard lower.hasPrefix("data:image/"), !lower.hasPrefix("data:image/svg"), let comma = url.firstIndex(of: ",") else { return nil }
        let header = url[..<comma].lowercased()
        guard header.contains(";base64") else { return nil }
        let body = String(url[url.index(after: comma)...]).trimmingCharacters(in: .whitespacesAndNewlines)
        return Data(base64Encoded: body, options: .ignoreUnknownCharacters)
    }

    /// The pictures in pasted HTML, by address, and whether they're all there is, matching the web's `picturesInHtml`.
    public static func picturesInHtml(_ html: String) -> (sources: [String], alone: Bool) {
        let entities: [String: String] = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": " "]
        func decode(_ s: String) -> String {
            var out = s
            if let rx = try? NSRegularExpression(pattern: "&#x([0-9a-f]+);", options: .caseInsensitive) {
                for m in rx.matches(in: out, range: NSRange(out.startIndex..., in: out)).reversed() {
                    if let r = Range(m.range(at: 1), in: out), let full = Range(m.range, in: out), let n = UInt32(out[r], radix: 16), let scalar = UnicodeScalar(n) {
                        out.replaceSubrange(full, with: String(scalar))
                    }
                }
            }
            if let rx = try? NSRegularExpression(pattern: "&#(\\d+);") {
                for m in rx.matches(in: out, range: NSRange(out.startIndex..., in: out)).reversed() {
                    if let r = Range(m.range(at: 1), in: out), let full = Range(m.range, in: out), let n = UInt32(out[r]), let scalar = UnicodeScalar(n) {
                        out.replaceSubrange(full, with: String(scalar))
                    }
                }
            }
            if let rx = try? NSRegularExpression(pattern: "&([a-z]+);", options: .caseInsensitive) {
                for m in rx.matches(in: out, range: NSRange(out.startIndex..., in: out)).reversed() {
                    if let r = Range(m.range(at: 1), in: out), let full = Range(m.range, in: out), let rep = entities[out[r].lowercased()] {
                        out.replaceSubrange(full, with: rep)
                    }
                }
            }
            return out
        }
        var sources: [String] = []
        if let imgRx = try? NSRegularExpression(pattern: "<img\\b[^>]*>", options: .caseInsensitive),
           let srcRx = try? NSRegularExpression(pattern: "\\ssrc\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", options: .caseInsensitive) {
            for m in imgRx.matches(in: html, range: NSRange(html.startIndex..., in: html)) {
                guard let tagRange = Range(m.range, in: html) else { continue }
                let tag = String(html[tagRange])
                guard let sm = srcRx.firstMatch(in: tag, range: NSRange(tag.startIndex..., in: tag)) else { continue }
                let raw = (1...3).compactMap { Range(sm.range(at: $0), in: tag).map { String(tag[$0]) } }.first ?? ""
                let address = decode(raw).trimmingCharacters(in: .whitespacesAndNewlines)
                let lower = address.lowercased()
                if (lower.hasPrefix("http://") || lower.hasPrefix("https://") || (lower.hasPrefix("data:image/") && !lower.hasPrefix("data:image/svg"))), !sources.contains(address) {
                    sources.append(address)
                }
            }
        }
        var stripped = html
        for pattern in ["<(script|style|title)\\b[\\s\\S]*?</\\1\\s*>", "<!--[\\s\\S]*?-->", "<[^>]*>"] {
            if let rx = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) {
                stripped = rx.stringByReplacingMatches(in: stripped, range: NSRange(stripped.startIndex..., in: stripped), withTemplate: "")
            }
        }
        let words = decode(stripped).trimmingCharacters(in: .whitespacesAndNewlines)
        return (sources, words.isEmpty)
    }

    /// Whether the body holds a photo: one of its own, or a link straight to a picture.
    public static func hasPhoto(_ content: JSONValue) -> Bool { !photoIds(content).isEmpty || linkUrls(content).contains(where: isImageUrl) }

    /// Whether the body holds a node of this type, or a text node with this mark.
    public static func holds(_ content: JSONValue, type: String, mark: Bool = false) -> Bool {
        var found = false
        walk(content) { n in
            guard !found else { return }
            if mark ? marks(n).contains(type) : n["type"]?.stringValue == type { found = true }
        }
        return found
    }

    /// How many items of the body's checklists are ticked, of how many; nil when it has none.
    public static func checklistProgress(_ content: JSONValue) -> (done: Int, total: Int)? {
        var done = 0
        var total = 0
        walk(content) { n in
            guard n["type"]?.stringValue == "taskItem" else { return }
            total += 1
            if n["attrs"]?["checked"]?.boolValue == true { done += 1 }
        }
        return total > 0 ? (done, total) : nil
    }

    // MARK: Files

    /// A file attached in the body, with what it was added with. A video keeps its still and shape; a sound its
    /// transcript, the language heard, when each stretch starts, and its loudness to draw it by.
    public struct FileInfo: Sendable, Hashable, Identifiable {
        public var id: String
        public var name: String
        public var mime: String?
        public var size: Int64?
        public var poster: String?
        public var width: Double?
        public var height: Double?
        public var duration: Double?
        public var transcript: String?
        public var language: String?
        public var cues: [Cue] = []
        public var peaks: [Double] = []
        public var look: MediaLook? = nil

        public var isVideo: Bool { mime?.hasPrefix("video/") ?? false }
        public var isAudio: Bool { mime?.hasPrefix("audio/") ?? false }
        public var symbol: String { Doc.fileSymbol(mime: mime) }
    }

    /// A photo as an entry holds it.
    /// A photo's block, with its size in pixels when known, so its shape is known before it loads (`photoRatios`).
    public static func photoNode(_ id: String, width: Double? = nil, height: Double? = nil) -> JSONValue {
        var attrs: [String: JSONValue] = ["id": .string(id)]
        if let width, let height, width > 0, height > 0 {
            attrs["width"] = .int(Int64(width.rounded()))
            attrs["height"] = .int(Int64(height.rounded()))
        }
        return ["type": "photo", "attrs": .object(attrs)]
    }

    /// A file as an entry holds it, with what else is known: a video's still and shape, a sound's length, and any
    /// `extra` attributes.
    public static func fileNode(
        id: String, name: String, mime: String, size: Int64, poster: String? = nil, width: Double? = nil, height: Double? = nil,
        duration: Double? = nil, extra: [String: JSONValue] = [:]
    ) -> JSONValue {
        var attrs: [String: JSONValue] = ["id": .string(id), "name": .string(name), "mime": .string(mime), "size": .int(size)]
        if let poster { attrs["poster"] = .string(poster) }
        if let width { attrs["width"] = .double(width) }
        if let height { attrs["height"] = .double(height) }
        if let duration { attrs["duration"] = .double(duration) }
        attrs.merge(extra) { _, new in new }
        return ["type": "file", "attrs": .object(attrs)]
    }

    /// The SF Symbol a file is shown with, the same everywhere it shows.
    public static func fileSymbol(mime: String?) -> String {
        let m = mime ?? ""
        if m.hasPrefix("video/") { return "film" }
        if m.hasPrefix("audio/") { return "waveform" }
        if m.hasPrefix("image/") { return "photo" }
        if m == "application/pdf" { return "doc.richtext" }
        if m.contains("zip") { return "doc.zipper" }
        if m.contains("sheet") || m.contains("excel") || m.contains("csv") { return "tablecells" }
        return "doc"
    }

    public struct Cue: Sendable, Hashable {
        public var start: Double
        public var text: String
    }

    static func positive(_ v: JSONValue?) -> Double? {
        switch v {
        case .int(let i) where i > 0: Double(i)
        case .double(let d) where d.isFinite && d > 0: d
        default: nil
        }
    }

    public static func files(_ content: JSONValue) -> [FileInfo] {
        var out: [FileInfo] = []
        walk(content) { n in
            guard n["type"]?.stringValue == "file", let a = n["attrs"], let id = a["id"]?.stringValue else { return }
            let name = a["name"]?.stringValue ?? ""
            let mime = a["mime"]?.stringValue
            var file = FileInfo(id: id, name: name.isEmpty ? "Untitled" : name, mime: mime?.isEmpty == false ? mime : nil, size: a["size"]?.intValue.flatMap { $0 >= 0 ? $0 : nil })
            if file.isVideo {
                file.poster = a["poster"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
                file.width = positive(a["width"])
                file.height = positive(a["height"])
                file.duration = positive(a["duration"])
                file.look = a["look"]?.stringValue.flatMap(MediaLook.init(rawValue:))
            }
            if file.isAudio {
                file.duration = positive(a["duration"])
                file.transcript = a["transcript"]?.stringValue
                file.language = a["language"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
                file.cues = (a["cues"]?.arrayValue ?? []).compactMap { c in
                    let start: Double? =
                        switch c["start"] {
                        case .int(let i): Double(i)
                        case .double(let d): d
                        default: nil
                        }
                    guard let start, start >= 0, let text = c["text"]?.stringValue else { return nil }
                    return Cue(start: start, text: text)
                }
                file.peaks = (a["peaks"]?.arrayValue ?? []).compactMap { p in
                    switch p {
                    case .int(let i): Double(max(0, min(100, i)))
                    case .double(let d) where d.isFinite: max(0, min(100, d))
                    default: nil
                    }
                }
            }
            out.append(file)
        }
        return out
    }

    /// A photo or a video, as they show together.
    public enum Media: Sendable, Hashable, Identifiable {
        case photo(String)
        case video(FileInfo)
        public var id: String {
            switch self {
            case .photo(let id): id
            case .video(let file): file.id
            }
        }
    }

    public static func media(_ content: JSONValue) -> [Media] {
        var items: [Media] = []
        walk(content) { n in
            if n["type"]?.stringValue == "photo", let id = n["attrs"]?["id"]?.stringValue { items.append(.photo(id)) }
            if n["type"]?.stringValue == "file", let file = files(n).first, file.isVideo { items.append(.video(file)) }
        }
        return items
    }

    /// Each photo's width over its height, by ID, where its block says (one added since 2026-11-26 keeps its size), so
    /// it can be laid out at its shape before it loads, as the web's `mediaItems` gives `ratio`.
    public static func photoRatios(_ content: JSONValue) -> [String: Double] {
        var out: [String: Double] = [:]
        walk(content) { n in
            guard n["type"]?.stringValue == "photo", let a = n["attrs"], let id = a["id"]?.stringValue,
                  let w = positive(a["width"]), let h = positive(a["height"]) else { return }
            out[id] = w / h
        }
        return out
    }

    /// Look (`round`, `gif`, `sticker`) for each photo/video ID in `content`.
    public static func mediaLooks(_ content: JSONValue) -> [String: MediaLook] {
        var out: [String: MediaLook] = [:]
        walk(content) { n in
            let t = n["type"]?.stringValue
            guard (t == "photo" || t == "file"), let a = n["attrs"], let id = a["id"]?.stringValue,
                  let look = a["look"]?.stringValue.flatMap(MediaLook.init(rawValue:)) else { return }
            out[id] = look
        }
        return out
    }

    /// Look (`round`, `gif`, `sticker`) of a specific media ID inside `content`.
    public static func mediaLook(_ content: JSONValue, id: String) -> MediaLook? {
        mediaLooks(content)[id]
    }

    /// True if `id` is marked as a sticker in `content` (excluded from Photos page, no LIVE badge).
    public static func isSticker(_ content: JSONValue, id: String) -> Bool {
        mediaLook(content, id: id) == .sticker
    }

    /// A video's still is kept beside it, as a photo.
    public static func posterId(_ videoId: String) -> String { "\(videoId)-poster" }

    /// A clip's length as a player shows it: "0:07", "4:05", "1:02:09".
    public static func clipLength(_ seconds: Double) -> String {
        let s = max(0, Int(seconds.rounded()))
        let h = s / 3600
        let m = (s % 3600) / 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s % 60) : String(format: "%d:%02d", m, s % 60)
    }
}
