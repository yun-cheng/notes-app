import CryptoKit
import Foundation

/// Pure cross-platform parsers, deterministic SHA-256 IDs, and multi-device link reconcilers for Google Keep, Day One,
/// Notion API blocks, Google Photos Picker, smart Markdown/Notion embeds, and Telegram/Notion synced links.
/// Every SHA-256 ID formula matches Web and Android byte-for-byte.
public enum ExternalImporters {
    private static func shaHex(_ input: String, bytes: Int) -> String {
        let digest = Array(SHA256.hash(data: Data(input.utf8)).prefix(bytes))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private static func doubleVal(_ v: JSONValue?) -> Double? {
        switch v {
        case .double(let d): d
        case .int(let i): Double(i)
        default: nil
        }
    }

    private static func isHttpURL(_ url: String) -> Bool {
        let lower = url.lowercased()
        return lower.hasPrefix("http://") || lower.hasPrefix("https://")
    }

    // MARK: - 1. Google Keep Takeout JSON

    public struct KeepAttachment: Sendable, Hashable {
        public let filePath: String
        public let mimetype: String
        public init(filePath: String, mimetype: String) {
            self.filePath = filePath
            self.mimetype = mimetype
        }
    }

    public struct ParsedKeepNote: Sendable, Hashable {
        public let title: String
        public let content: JSONValue
        public let tags: [String]
        public let color: String?
        public let pinnedAt: Int64?
        public let archived: Bool
        public let trashed: Bool
        public let createdAt: Int64
        public let editedAt: Int64?
        public let attachments: [KeepAttachment]
        public let dedupSeed: String
    }

    private static let keepColorMap: [String: String] = [
        "RED": "red", "CORAL": "red",
        "ORANGE": "orange", "PEACH": "orange", "BROWN": "orange", "CLAY": "orange",
        "YELLOW": "yellow", "SAND": "yellow",
        "GREEN": "green", "SAGE": "green", "MINT": "green",
        "TEAL": "blue", "BLUE": "blue", "CERULEAN": "blue", "FOG": "blue", "STORM": "blue", "DARKBLUE": "blue", "DARK_BLUE": "blue",
        "PURPLE": "purple", "DUSK": "purple",
        "PINK": "pink", "BLOSSOM": "pink",
        "GRAY": "gray", "GREY": "gray", "CHALK": "gray",
    ]

    public static func mapKeepColor(_ raw: String?) -> String? {
        guard let raw else { return nil }
        return keepColorMap[raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()]
    }

    public static func isKeepNoteJSON(_ el: JSONValue) -> Bool {
        guard let obj = el.objectValue else { return false }
        let hasBody = obj["textContent"] != nil || obj["listContent"] != nil
        let hasMeta = obj["isTrashed"] != nil || obj["isPinned"] != nil || obj["userEditedTimestampUsec"] != nil || obj["createdTimestampUsec"] != nil
        return hasBody && hasMeta
    }

    public static func parseKeepNote(_ el: JSONValue, now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> ParsedKeepNote? {
        guard let obj = el.objectValue, isKeepNoteJSON(el) else { return nil }
        let title = (obj["title"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let textContent = (obj["textContent"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        let listItems: [(String, Bool)] = (obj["listContent"]?.arrayValue ?? []).compactMap { item in
            guard let o = item.objectValue else { return nil }
            let text = (o["text"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : (text, o["isChecked"]?.boolValue == true)
        }
        let attachments: [KeepAttachment] = (obj["attachments"]?.arrayValue ?? []).compactMap { att in
            guard let o = att.objectValue else { return nil }
            let path = (o["filePath"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return path.isEmpty ? nil : KeepAttachment(filePath: path, mimetype: o["mimetype"]?.stringValue ?? "")
        }
        let annotationUrls: [String] = (obj["annotations"]?.arrayValue ?? []).compactMap { ann in
            let url = (ann["url"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return (isHttpURL(url) && !textContent.contains(url)) ? url : nil
        }

        if title.isEmpty && textContent.isEmpty && listItems.isEmpty && attachments.isEmpty && annotationUrls.isEmpty {
            return nil
        }

        var blocks: [JSONValue] = []
        if !textContent.isEmpty, let textBlocks = Doc.fromText(textContent)["content"]?.arrayValue {
            blocks.append(contentsOf: textBlocks)
        }
        if !listItems.isEmpty {
            let taskItems: [JSONValue] = listItems.map { text, checked in
                [
                    "type": "taskItem",
                    "attrs": ["checked": .bool(checked)],
                    "content": [["type": "paragraph", "content": [["type": "text", "text": .string(text)]]]],
                ]
            }
            blocks.append(["type": "taskList", "content": .array(taskItems)])
        }
        for url in annotationUrls {
            blocks.append([
                "type": "paragraph",
                "content": [[
                    "type": "text",
                    "text": .string(url),
                    "marks": [["type": "link", "attrs": ["href": .string(url)]]],
                ]],
            ])
        }
        if blocks.isEmpty { blocks.append(["type": "paragraph"]) }

        let rawCreatedUsec = (obj["createdTimestampUsec"]?.intValue).flatMap { $0 > 0 ? $0 : nil } ?? 0
        let editedUsec = (obj["userEditedTimestampUsec"]?.intValue).flatMap { $0 > 0 ? $0 : nil } ?? 0
        let createdUsec = rawCreatedUsec > 0 ? rawCreatedUsec : (editedUsec > 0 ? editedUsec : now * 1000)
        let createdAt = min(createdUsec / 1000, now)
        let editedAt: Int64? = editedUsec > createdUsec ? min(editedUsec / 1000, now) : nil

        var tags: [String] = []
        for label in obj["labels"]?.arrayValue ?? [] {
            let n = (label["name"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !n.isEmpty && !tags.contains(n) { tags.append(n) }
        }

        let attSeed = attachments.map(\.filePath).joined(separator: "\n")
        let dedupSeed: String = rawCreatedUsec > 0
            ? "ts:\(rawCreatedUsec)\u{0000}\(attSeed)"
            : "content:\(title)\u{0000}\(textContent)\u{0000}\(listItems.map(\.0).joined(separator: "\n"))\u{0000}\(attSeed)"

        return ParsedKeepNote(
            title: title,
            content: ["type": "doc", "content": .array(blocks)],
            tags: tags,
            color: mapKeepColor(obj["color"]?.stringValue),
            pinnedAt: obj["isPinned"]?.boolValue == true ? createdAt : nil,
            archived: obj["isArchived"]?.boolValue == true,
            trashed: obj["isTrashed"]?.boolValue == true,
            createdAt: createdAt,
            editedAt: editedAt,
            attachments: attachments,
            dedupSeed: dedupSeed
        )
    }

    /// Deterministic card ID matching Web (`keepCardId`) and Android (`keep-<24 hex>`) byte-for-byte.
    public static func keepCardId(vaultId: String, dedupSeed: String) -> String {
        "keep-\(shaHex("keep:\(vaultId)\u{0000}\(dedupSeed)", bytes: 12))"
    }

    // MARK: - 2. Day One JSON

    public struct DayOneMediaRef: Sendable, Hashable {
        public let kind: String
        public let md5: String
        public let ext: String
        public init(kind: String, md5: String, ext: String) {
            self.kind = kind
            self.md5 = md5
            self.ext = ext
        }
    }

    public struct ParsedDayOneEntry: Sendable, Hashable {
        public let uuid: String
        public let title: String
        public let content: JSONValue
        public let createdAt: Int64
        public let editedAt: Int64?
        public let tags: [String]
        public let pinnedAt: Int64?
        public let location: CardLocation?
        public let media: [DayOneMediaRef]
    }

    nonisolated(unsafe) private static let momentImgRe =
        try! NSRegularExpression(pattern: #"!\[[^\]]*\]\(dayone-moment:/+[^)]+\)"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let leadingH1Re =
        try! NSRegularExpression(pattern: #"^#\s+([^\n]+)(?:\n+([\s\S]*))?$"#)

    private static func parseISO8601Millis(_ s: String) -> Int64? {
        let f1 = ISO8601DateFormatter()
        f1.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f1.date(from: s) { return Int64((d.timeIntervalSince1970 * 1000).rounded()) }
        let f2 = ISO8601DateFormatter()
        f2.formatOptions = [.withInternetDateTime]
        if let d = f2.date(from: s) { return Int64((d.timeIntervalSince1970 * 1000).rounded()) }
        return nil
    }

    public static func isDayOneJSON(_ el: JSONValue) -> Bool {
        guard let entries = el["entries"]?.arrayValue, let first = entries.first?.objectValue else { return false }
        return first["creationDate"]?.stringValue != nil && (first["text"] != nil || first["uuid"] != nil)
    }

    public static func parseDayOneExport(_ el: JSONValue, now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> [ParsedDayOneEntry] {
        guard isDayOneJSON(el), let entries = el["entries"]?.arrayValue else { return [] }
        var out: [ParsedDayOneEntry] = []
        for item in entries {
            guard let e = item.objectValue,
                  let createdStr = e["creationDate"]?.stringValue,
                  let createdMs = parseISO8601Millis(createdStr) else { continue }
            let createdAt = min(createdMs, now)
            let modifiedMs = e["modifiedDate"]?.stringValue.flatMap(parseISO8601Millis)
            let editedAt: Int64? = (modifiedMs != nil && modifiedMs! > createdMs) ? min(modifiedMs!, now) : nil
            let rawText = e["text"]?.stringValue ?? ""
            let strippedMoment = momentImgRe.stringByReplacingMatches(
                in: rawText, range: NSRange(location: 0, length: (rawText as NSString).length), withTemplate: ""
            )
            let cleaned = strippedMoment.replacingOccurrences(of: "\\.", with: ".").trimmingCharacters(in: .whitespacesAndNewlines)

            var media: [DayOneMediaRef] = []
            for p in e["photos"]?.arrayValue ?? [] {
                if let md5 = p["md5"]?.stringValue, !md5.isEmpty {
                    let ext = p["type"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 } ?? "jpeg"
                    media.append(DayOneMediaRef(kind: "photo", md5: md5, ext: ext))
                }
            }
            for v in e["videos"]?.arrayValue ?? [] {
                if let md5 = v["md5"]?.stringValue, !md5.isEmpty {
                    let ext = v["type"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 } ?? "mov"
                    media.append(DayOneMediaRef(kind: "video", md5: md5, ext: ext))
                }
            }
            if cleaned.isEmpty && media.isEmpty { continue }

            var title = ""
            var body = cleaned
            let nsCleaned = cleaned as NSString
            if let h1 = leadingH1Re.firstMatch(in: cleaned, range: NSRange(location: 0, length: nsCleaned.length)) {
                let r1 = h1.range(at: 1)
                if r1.location != NSNotFound { title = nsCleaned.substring(with: r1).trimmingCharacters(in: .whitespacesAndNewlines) }
                let r2 = h1.range(at: 2)
                body = r2.location != NSNotFound ? nsCleaned.substring(with: r2).trimmingCharacters(in: .whitespacesAndNewlines) : ""
            }

            var tags: [String] = []
            for t in e["tags"]?.arrayValue ?? [] {
                let n = (t.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !n.isEmpty && !tags.contains(n) { tags.append(n) }
            }

            var location: CardLocation? = nil
            if let loc = e["location"]?.objectValue,
               let lat = doubleVal(loc["latitude"]), let lng = doubleVal(loc["longitude"]),
               lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180, !(lat == 0 && lng == 0) {
                let parts = ["placeName", "localityName", "administrativeArea", "country"].compactMap { key -> String? in
                    let s = (loc[key]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    return s.isEmpty ? nil : s
                }
                let label = parts.prefix(2).joined(separator: ", ")
                location = CardLocation(lat: lat, lng: lng, label: label.isEmpty ? nil : label)
            }

            let uuidRaw = (e["uuid"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let uuid = uuidRaw.isEmpty ? "\(createdAt)-\(out.count)" : uuidRaw
            out.append(ParsedDayOneEntry(
                uuid: uuid,
                title: title,
                content: MarkdownImport.doc(body),
                createdAt: createdAt,
                editedAt: editedAt,
                tags: tags,
                pinnedAt: e["starred"]?.boolValue == true ? createdAt : nil,
                location: location,
                media: media
            ))
        }
        return out
    }

    /// Deterministic card ID matching Web (`dayOneCardId`) and Android (`do-<24 hex>`) byte-for-byte.
    public static func dayOneCardId(vaultId: String, uuid: String) -> String {
        "do-\(shaHex("dayone:\(vaultId)\u{0000}\(uuid)", bytes: 12))"
    }

    // MARK: - 3. Notion API Block Tree -> TipTap Doc + IDs

    public struct NotionMediaRef: Sendable, Hashable {
        public let url: String
        public let name: String
        public let kind: String
        public init(url: String, name: String, kind: String) {
            self.url = url
            self.name = name
            self.kind = kind
        }
    }

    public struct NotionDocResult: Sendable, Hashable {
        public let content: JSONValue
        public let media: [NotionMediaRef]
    }

    private static func richTextNodes(_ items: [JSONValue]?) -> [JSONValue] {
        guard let items else { return [] }
        var out: [JSONValue] = []
        for raw in items {
            guard let o = raw.objectValue else { continue }
            let text = o["plain_text"]?.stringValue ?? ""
            if text.isEmpty { continue }
            let ann = o["annotations"]?.objectValue
            var marks: [JSONValue] = []
            // TipTap's `code` mark excludes all other marks.
            if ann?["code"]?.boolValue == true {
                marks.append(["type": "code"])
            } else {
                if ann?["bold"]?.boolValue == true { marks.append(["type": "bold"]) }
                if ann?["italic"]?.boolValue == true { marks.append(["type": "italic"]) }
                if ann?["strikethrough"]?.boolValue == true { marks.append(["type": "strike"]) }
                if let href = o["href"]?.stringValue, isHttpURL(href) {
                    marks.append(["type": "link", "attrs": ["href": .string(href)]])
                }
            }
            if marks.isEmpty {
                out.append(["type": "text", "text": .string(text)])
            } else {
                out.append(["type": "text", "text": .string(text), "marks": .array(marks)])
            }
        }
        return out
    }

    private static func plainOf(_ items: [JSONValue]?) -> String {
        (items ?? []).compactMap { $0["plain_text"]?.stringValue }.joined()
    }

    private static func extractNotionFileURL(_ payload: [String: JSONValue]?) -> (String, String)? {
        guard let payload else { return nil }
        let type = payload["type"]?.stringValue
        let url: String? = switch type {
        case "file": payload["file"]?["url"]?.stringValue
        case "external": payload["external"]?["url"]?.stringValue
        default: nil
        }
        guard let url, isHttpURL(url) else { return nil }
        let explicit = (payload["name"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let name: String = !explicit.isEmpty
            ? explicit
            : (URL(string: url)?.lastPathComponent.removingPercentEncoding.flatMap { $0.isEmpty ? nil : $0 } ?? "attachment")
        return (url, name)
    }

    private static func collectNotionBlocks(_ list: [JSONValue], media: inout [NotionMediaRef]) -> [JSONValue] {
        var nodes: [JSONValue] = []
        var i = 0
        while i < list.count {
            guard let b = list[i].objectValue else { i += 1; continue }
            let type = b["type"]?.stringValue ?? ""
            let payload = b[type]?.objectValue

            if type == "bulleted_list_item" || type == "numbered_list_item" || type == "to_do" {
                let listType: String = switch type {
                case "bulleted_list_item": "bulletList"
                case "numbered_list_item": "orderedList"
                default: "taskList"
                }
                var items: [JSONValue] = []
                while i < list.count, list[i]["type"]?.stringValue == type {
                    let cur = list[i]
                    let p = cur[type]?.objectValue
                    let inline = richTextNodes(p?["rich_text"]?.arrayValue)
                    var itemContent: [JSONValue] = [
                        inline.isEmpty ? ["type": "paragraph"] : ["type": "paragraph", "content": .array(inline)],
                    ]
                    if let children = cur["children"]?.arrayValue, !children.isEmpty {
                        itemContent.append(contentsOf: collectNotionBlocks(children, media: &media))
                    }
                    if type == "to_do" {
                        items.append([
                            "type": "taskItem",
                            "attrs": ["checked": .bool(p?["checked"]?.boolValue == true)],
                            "content": .array(itemContent),
                        ])
                    } else {
                        items.append(["type": "listItem", "content": .array(itemContent)])
                    }
                    i += 1
                }
                nodes.append(["type": .string(listType), "content": .array(items)])
                continue
            }

            switch type {
            case "paragraph", "toggle":
                let inline = richTextNodes(payload?["rich_text"]?.arrayValue)
                if !inline.isEmpty { nodes.append(["type": "paragraph", "content": .array(inline)]) }
            case "heading_1", "heading_2", "heading_3":
                let inline = richTextNodes(payload?["rich_text"]?.arrayValue)
                let level: Int64 = type == "heading_1" ? 2 : 3
                if !inline.isEmpty { nodes.append(["type": "heading", "attrs": ["level": .int(level)], "content": .array(inline)]) }
            case "quote", "callout":
                let inline = richTextNodes(payload?["rich_text"]?.arrayValue)
                let emoji = payload?["icon"]?["emoji"]?.stringValue
                let lead: [JSONValue] = (emoji?.isEmpty == false) ? ([["type": "text", "text": .string("\(emoji!) ")]] + inline) : inline
                if !lead.isEmpty { nodes.append(["type": "blockquote", "content": [["type": "paragraph", "content": .array(lead)]]]) }
            case "code":
                let code = plainOf(payload?["rich_text"]?.arrayValue)
                let lang = payload?["language"]?.stringValue
                var fields: [String: JSONValue] = ["type": "codeBlock"]
                if let lang, !lang.isEmpty, lang != "plain text" { fields["attrs"] = ["language": .string(lang)] }
                if !code.isEmpty { fields["content"] = [["type": "text", "text": .string(code)]] }
                nodes.append(.object(fields))
            case "equation":
                let expr = (payload?["expression"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !expr.isEmpty { nodes.append(["type": "codeBlock", "content": [["type": "text", "text": .string(expr)]]]) }
            case "table_row":
                let cells = payload?["cells"]?.arrayValue ?? []
                let text = cells.map { plainOf($0.arrayValue).trimmingCharacters(in: .whitespacesAndNewlines) }
                    .joined(separator: " | ").trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { nodes.append(["type": "paragraph", "content": [["type": "text", "text": .string(text)]]]) }
            case "child_page", "child_database":
                let title = (payload?["title"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !title.isEmpty { nodes.append(["type": "paragraph", "content": [["type": "text", "text": .string(title)]]]) }
            case "divider":
                nodes.append(["type": "horizontalRule"])
            case "bookmark", "embed", "link_preview":
                let url = payload?["url"]?.stringValue ?? ""
                if isHttpURL(url) {
                    nodes.append([
                        "type": "paragraph",
                        "content": [[
                            "type": "text",
                            "text": .string(url),
                            "marks": [["type": "link", "attrs": ["href": .string(url)]]],
                        ]],
                    ])
                }
            case "image", "video", "audio", "file", "pdf":
                if let (url, name) = extractNotionFileURL(payload) {
                    let kind: String = switch type {
                    case "image": "photo"
                    case "video": "video"
                    case "audio": "audio"
                    default: "file"
                    }
                    media.append(NotionMediaRef(url: url, name: name, kind: kind))
                }
                let caption = richTextNodes(payload?["caption"]?.arrayValue)
                if !caption.isEmpty { nodes.append(["type": "paragraph", "content": .array(caption)]) }
            default:
                let inline = richTextNodes(payload?["rich_text"]?.arrayValue)
                if !inline.isEmpty { nodes.append(["type": "paragraph", "content": .array(inline)]) }
            }

            if let children = b["children"]?.arrayValue, !children.isEmpty {
                nodes.append(contentsOf: collectNotionBlocks(children, media: &media))
            }
            i += 1
        }
        return nodes
    }

    public static func notionBlocksToDoc(_ blocks: [JSONValue]) -> NotionDocResult {
        var media: [NotionMediaRef] = []
        var nodes = collectNotionBlocks(blocks, media: &media)
        if nodes.isEmpty { nodes.append(["type": "paragraph"]) }
        return NotionDocResult(content: ["type": "doc", "content": .array(nodes)], media: media)
    }

    /// Deterministic card ID matching Web (`notionCardId`) and Android (`ntn-<24 hex>`) byte-for-byte.
    public static func notionCardId(vaultId: String, notionPageId: String) -> String {
        let clean = notionPageId.replacingOccurrences(of: "-", with: "").lowercased()
        return "ntn-\(shaHex("notion:\(vaultId)\u{0000}\(clean)", bytes: 12))"
    }

    /// Deterministic attachment ID matching Web (`notionAttachmentId`) and Android (`ntnatt-<20 hex>`) byte-for-byte.
    public static func notionAttachmentId(vaultId: String, notionPageId: String, mediaIndex: Int, mediaName: String) -> String {
        let clean = notionPageId.replacingOccurrences(of: "-", with: "").lowercased()
        return "ntnatt-\(shaHex("notion-att:\(vaultId)\u{0000}\(clean)\u{0000}\(mediaIndex)\u{0000}\(mediaName.lowercased())", bytes: 10))"
    }

    // MARK: - 4. Google Photos Picker Deterministic IDs

    public static func googlePhotoCardId(vaultId: String, itemId: String) -> String {
        "gp-\(shaHex("gphotos:\(vaultId)\u{0000}\(itemId)", bytes: 12))"
    }

    public static func googlePhotoAttachmentId(vaultId: String, itemId: String) -> String {
        "gpatt-\(shaHex("gphotos-att:\(vaultId)\u{0000}\(itemId)", bytes: 10))"
    }

    // MARK: - 5. Smart Notion / Obsidian Markdown Helpers

    nonisolated(unsafe) private static let notionUuidSuffixRe =
        try! NSRegularExpression(pattern: #"\s+[0-9a-f]{32}$"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let notionPathUuidRe =
        try! NSRegularExpression(pattern: #"\s+[0-9a-f]{32}(?:\.[^.]+)?$"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let uriSchemeRe =
        try! NSRegularExpression(pattern: #"^[a-z][a-z0-9+.-]*:"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let wikiEmbedRe =
        try! NSRegularExpression(pattern: #"!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]"#)
    nonisolated(unsafe) private static let mdExtRe =
        try! NSRegularExpression(pattern: #"\.(md|markdown|mdown|txt)$"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let fileExtRe =
        try! NSRegularExpression(pattern: #"\.[a-z0-9]{2,6}$"#, options: [.caseInsensitive])

    public static func stripNotionUuid(_ name: String) -> String {
        let out = notionUuidSuffixRe.stringByReplacingMatches(
            in: name, range: NSRange(location: 0, length: (name as NSString).length), withTemplate: ""
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        return out.isEmpty ? name : out
    }

    public static func hasNotionUuid(_ path: String) -> Bool {
        path.replacingOccurrences(of: "\\", with: "/").split(separator: "/").contains { seg in
            let s = String(seg)
            return notionPathUuidRe.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) != nil
        }
    }

    public struct LocalMediaRef: Sendable, Hashable {
        public let raw: String
        public let resolved: String
        public let basename: String
    }

    public static func extractLocalMediaRefs(
        markdown: String,
        filePath: String,
        hasFile: ((LocalMediaRef) -> Bool)? = nil
    ) -> (cleaned: String, refs: [LocalMediaRef]) {
        let normPath = filePath.replacingOccurrences(of: "\\", with: "/")
        let dir = normPath.contains("/") ? String(normPath[..<normPath.lastIndex(of: "/")!]) : ""
        var refs: [LocalMediaRef] = []

        func resolveRef(_ rawTarget: String) -> LocalMediaRef? {
            var decoded = rawTarget.trimmingCharacters(in: .whitespacesAndNewlines)
            if decoded.hasPrefix("<") && decoded.hasSuffix(">") && decoded.count >= 2 {
                decoded = String(decoded.dropFirst().dropLast())
            }
            decoded = decoded.removingPercentEncoding ?? decoded
            if let hash = decoded.firstIndex(of: "#") { decoded = String(decoded[..<hash]) }
            if let q = decoded.firstIndex(of: "?") { decoded = String(decoded[..<q]) }
            decoded = decoded.replacingOccurrences(of: "\\", with: "/")
            if decoded.hasPrefix("./") { decoded = String(decoded.dropFirst(2)) }
            guard !decoded.isEmpty else { return nil }
            if uriSchemeRe.firstMatch(in: decoded, range: NSRange(location: 0, length: (decoded as NSString).length)) != nil {
                return nil
            }
            let joined = dir.isEmpty ? decoded : "\(dir)/\(decoded)"
            var stack: [String] = []
            for part in joined.split(separator: "/").map(String.init) {
                if part.isEmpty || part == "." { continue }
                if part == ".." { if !stack.isEmpty { stack.removeLast() } }
                else { stack.append(part) }
            }
            let resolved = stack.joined(separator: "/")
            let basename = stack.last ?? decoded
            return LocalMediaRef(raw: rawTarget, resolved: resolved, basename: basename)
        }

        func stripTitle(_ raw: String) -> String {
            let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if t.hasPrefix("<"), let close = t.firstIndex(of: ">") {
                return String(t[t.index(after: t.startIndex)..<close]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            for quote in ["\"", "'"] {
                if t.hasSuffix(quote), let open = t.dropLast().lastIndex(of: Character(quote)), open > t.startIndex {
                    let before = t[..<open]
                    if before.last?.isWhitespace == true {
                        return before.trimmingCharacters(in: .whitespacesAndNewlines)
                    }
                }
            }
            return t
        }

        func replaceMdEmbeds(_ segment: String) -> String {
            let chars = Array(segment)
            var out = ""
            var i = 0
            while i < chars.count {
                if i + 1 < chars.count && chars[i] == "!" && chars[i + 1] == "[" {
                    var k = i + 2
                    var altEnd = -1
                    while k + 1 < chars.count {
                        if chars[k] == "]" && chars[k + 1] == "(" { altEnd = k; break }
                        if chars[k] == "\n" { break }
                        k += 1
                    }
                    if altEnd > 0 {
                        var depth = 1
                        var j = altEnd + 2
                        while j < chars.count && depth > 0 {
                            if chars[j] == "\\" && j + 1 < chars.count { j += 2; continue }
                            if chars[j] == "(" { depth += 1 }
                            else if chars[j] == ")" { depth -= 1 }
                            j += 1
                        }
                        if depth == 0 {
                            let whole = String(chars[i..<j])
                            let rawTarget = stripTitle(String(chars[(altEnd + 2)..<(j - 1)]))
                            if let found = resolveRef(rawTarget), hasFile?(found) ?? true {
                                refs.append(found)
                            } else {
                                out.append(whole)
                            }
                            i = j
                            continue
                        }
                    }
                }
                out.append(chars[i])
                i += 1
            }
            return out
        }

        func processProse(_ segment: String) -> String {
            let step1 = replaceMdEmbeds(segment)
            let ns = step1 as NSString
            let matches = wikiEmbedRe.matches(in: step1, range: NSRange(location: 0, length: ns.length))
            if matches.isEmpty { return step1 }
            var out = ""
            var cursor = 0
            for m in matches {
                out.append(ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor)))
                let target = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
                let tRange = NSRange(location: 0, length: (target as NSString).length)
                let hasExt = fileExtRe.firstMatch(in: target, range: tRange) != nil
                let isMd = mdExtRe.firstMatch(in: target, range: tRange) != nil
                if hasExt && !isMd, let found = resolveRef(target), hasFile?(found) ?? true {
                    refs.append(found)
                } else {
                    out.append(ns.substring(with: m.range))
                }
                cursor = m.range.location + m.range.length
            }
            out.append(ns.substring(from: cursor))
            return out
        }

        func processLineWithInlineCode(_ line: String) -> String {
            let chars = Array(line)
            var out = ""
            var buf = ""
            var i = 0
            while i < chars.count {
                if chars[i] == "`" {
                    if !buf.isEmpty { out.append(processProse(buf)); buf = "" }
                    var tickCount = 0
                    while i + tickCount < chars.count && chars[i + tickCount] == "`" { tickCount += 1 }
                    var j = i + tickCount
                    var closed = -1
                    while j + tickCount <= chars.count {
                        var match = true
                        for t in 0..<tickCount where chars[j + t] != "`" { match = false; break }
                        if match { closed = j + tickCount; break }
                        j += 1
                    }
                    if closed > 0 {
                        out.append(String(chars[i..<closed]))
                        i = closed
                    } else {
                        out.append(String(chars[i..<(i + tickCount)]))
                        i += tickCount
                    }
                } else {
                    buf.append(chars[i])
                    i += 1
                }
            }
            if !buf.isEmpty { out.append(processProse(buf)) }
            return out
        }

        var fence: String? = nil
        let outLines = markdown.components(separatedBy: "\n").map { line -> String in
            let trimmed = line.drop(while: { $0 == " " || $0 == "\t" })
            if let f = fence {
                if trimmed.hasPrefix(f) && trimmed.dropFirst(f.count).trimmingCharacters(in: .whitespaces).isEmpty {
                    fence = nil
                }
                return line
            }
            if trimmed.hasPrefix("```") {
                fence = String(trimmed.prefix(while: { $0 == "`" }))
                return line
            }
            if trimmed.hasPrefix("~~~") {
                fence = String(trimmed.prefix(while: { $0 == "~" }))
                return line
            }
            return processLineWithInlineCode(line)
        }
        return (outLines.joined(separator: "\n"), refs)
    }

    // MARK: - 6. Cross-Device Notion Link Reconciler

    public struct LinkedNotionSource: Codable, Sendable, Hashable, Identifiable {
        public let id: String
        public let type: String
        public let title: String
        public let vaultId: String
        public let lastSyncedAt: Int64
        public let updatedAt: Int64

        public init(id: String, type: String = "page", title: String, vaultId: String, lastSyncedAt: Int64 = 0, updatedAt: Int64 = 0) {
            self.id = id
            self.type = type
            self.title = title
            self.vaultId = vaultId
            self.lastSyncedAt = lastSyncedAt
            self.updatedAt = updatedAt
        }
    }

    public struct NotionReconcileResult: Sendable, Equatable {
        public let next: [LinkedNotionSource]
        public let changed: Bool
        public let pushToServer: [LinkedNotionSource]
    }

    public static func reconcileNotionLinks(local: [LinkedNotionSource], remote: [SyncedIntegrationLink]) -> NotionReconcileResult {
        var byId: [String: LinkedNotionSource] = [:]
        for l in local { byId[l.id] = l }
        let remoteIds = Set(remote.map(\.sourceId))
        var changed = false

        for r in remote {
            let cur = byId[r.sourceId]
            if r.deleted {
                if let cur, r.updatedAt > max(cur.updatedAt, cur.lastSyncedAt) {
                    byId.removeValue(forKey: r.sourceId)
                    changed = true
                }
                continue
            }
            let rType = r.sourceType == "database" ? "database" : "page"
            if let cur {
                let mergedLast = max(cur.lastSyncedAt, r.lastSyncedAt)
                let mergedUpdated = max(cur.updatedAt, r.updatedAt)
                let nextTitle = (r.updatedAt >= cur.updatedAt && !r.title.isEmpty) ? r.title : cur.title
                let nextVault = (r.updatedAt >= cur.updatedAt && !r.vaultId.isEmpty) ? r.vaultId : cur.vaultId
                if mergedLast != cur.lastSyncedAt || nextTitle != cur.title || nextVault != cur.vaultId || mergedUpdated != cur.updatedAt {
                    byId[r.sourceId] = LinkedNotionSource(id: cur.id, type: rType, title: nextTitle, vaultId: nextVault, lastSyncedAt: mergedLast, updatedAt: mergedUpdated)
                    changed = true
                }
            } else {
                byId[r.sourceId] = LinkedNotionSource(id: r.sourceId, type: rType, title: r.title, vaultId: r.vaultId, lastSyncedAt: r.lastSyncedAt, updatedAt: r.updatedAt)
                changed = true
            }
        }
        let next = byId.values.sorted { max($0.updatedAt, $0.lastSyncedAt) > max($1.updatedAt, $1.lastSyncedAt) }
        let push = next.filter { !remoteIds.contains($0.id) }
        return NotionReconcileResult(next: next, changed: changed, pushToServer: push)
    }
}
