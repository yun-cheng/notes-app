import Foundation

/// Rich export helpers across macOS & iOS:
/// - RFC 5545 `.ics` calendar export for dated Todo cards
/// - Scoped Markdown + Media `.zip` archive with `assets/` and relative Markdown link rewriting
/// - Self-contained printable HTML document
public enum RichExport {
    public struct AssetData: Sendable {
        public let data: Data
        public let mime: String
        public let name: String?

        public init(data: Data, mime: String = "application/octet-stream", name: String? = nil) {
            self.data = data
            self.mime = mime
            self.name = name
        }
    }

    public struct AssetRef: Sendable, Equatable {
        public let refId: String
        public let fetchId: String
        public let name: String?
        public let mime: String?

        public init(refId: String, fetchId: String, name: String? = nil, mime: String? = nil) {
            self.refId = refId
            self.fetchId = fetchId
            self.name = name
            self.mime = mime
        }
    }

    public struct MediaZipResult: Sendable {
        public let zipData: Data
        public let cardCount: Int
        public let assetCount: Int

        public init(zipData: Data, cardCount: Int, assetCount: Int) {
            self.zipData = zipData
            self.cardCount = cardCount
            self.assetCount = assetCount
        }
    }

    public struct ZipEntry: Sendable {
        public let path: String
        public let data: Data

        public init(path: String, data: Data) {
            self.path = path
            self.data = data
        }
    }

    public struct MediaZipStats: Sendable {
        public let cardCount: Int
        public let assetCount: Int

        public init(cardCount: Int, assetCount: Int) {
            self.cardCount = cardCount
            self.assetCount = assetCount
        }
    }

    public struct ZipLimitError: LocalizedError, Sendable {
        public let message: String
        public var errorDescription: String? { message }
    }

    private static let mimeExt: [String: String] = [
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
        "image/gif": "gif",
        "image/avif": "avif",
        "image/heic": "heic",
        "video/mp4": "mp4",
        "video/quicktime": "mov",
        "video/webm": "webm",
        "audio/webm": "webm",
        "audio/mp4": "m4a",
        "audio/mpeg": "mp3",
        "audio/ogg": "ogg",
        "application/pdf": "pdf",
        "text/plain": "txt",
    ]

    nonisolated(unsafe) private static let attachLinkRe = try! NSRegularExpression(pattern: #"\(attachment:([^)]+)\)"#)

    private static func safeName(_ title: String, fallback: String = "Untitled") -> String {
        var name = title.replacing(/[\/\\:*?"<>|\x00-\x1f]/, with: " ").replacing(/\s+/, with: " ").trimmingCharacters(in: .whitespaces)
        while name.hasPrefix(".") { name.removeFirst() }
        let short = String(name.prefix(80)).trimmingCharacters(in: .whitespaces)
        return short.isEmpty ? fallback : short
    }

    private static func sniffMime(_ data: Data) -> String {
        let bytes = Array(data.prefix(12))
        if bytes.count >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF { return "image/jpeg" }
        if bytes.count >= 8 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47 { return "image/png" }
        if bytes.count >= 6 && bytes[0] == 0x47 && bytes[1] == 0x49 && bytes[2] == 0x46 { return "image/gif" }
        if bytes.count >= 12 && bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46 &&
            bytes[8] == 0x57 && bytes[9] == 0x45 && bytes[10] == 0x42 && bytes[11] == 0x50 { return "image/webp" }
        if bytes.count >= 4 && bytes[0] == 0x25 && bytes[1] == 0x50 && bytes[2] == 0x44 && bytes[3] == 0x46 { return "application/pdf" }
        if bytes.count >= 4 && bytes[0] == 0x4F && bytes[1] == 0x67 && bytes[2] == 0x67 && bytes[3] == 0x53 { return "audio/ogg" }
        if bytes.count >= 4 && bytes[0] == 0x1A && bytes[1] == 0x45 && bytes[2] == 0xDF && bytes[3] == 0xA3 { return "video/webm" }
        if bytes.count >= 3 && ((bytes[0] == 0x49 && bytes[1] == 0x44 && bytes[2] == 0x33) ||
            (bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)) { return "audio/mpeg" }
        if bytes.count >= 12 && bytes[4] == 0x66 && bytes[5] == 0x74 && bytes[6] == 0x79 && bytes[7] == 0x70 {
            let brand = String(bytes: bytes[8..<12], encoding: .ascii)?.lowercased() ?? ""
            if brand.hasPrefix("hei") || brand == "mif1" { return "image/heic" }
            if brand.hasPrefix("avi") { return "image/avif" }
            if brand == "qt  " { return "video/quicktime" }
            if brand.hasPrefix("m4a") { return "audio/mp4" }
            return "video/mp4"
        }
        return "application/octet-stream"
    }

    private static func assetFilename(id: String, givenName: String?, mime: String, data: Data, used: inout Set<String>) -> String {
        let rawBase: String
        if let g = givenName?.trimmingCharacters(in: .whitespacesAndNewlines), !g.isEmpty {
            rawBase = safeName(g, fallback: String(id.prefix(12)))
        } else {
            rawBase = String(id.prefix(16))
        }
        var stem = rawBase
        var ext = ""
        if let dot = rawBase.lastIndex(of: "."), dot > rawBase.startIndex {
            stem = String(rawBase[..<dot])
            ext = String(rawBase[rawBase.index(after: dot)...]).filter { $0.isLetter || $0.isNumber }.lowercased()
        }
        if ext.isEmpty {
            let cleanMime = mime.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
            let resolved = (cleanMime.isEmpty || cleanMime == "application/octet-stream") ? sniffMime(data) : cleanMime
            ext = mimeExt[resolved] ?? "bin"
        }
        if stem.isEmpty { stem = String(id.prefix(12)) }
        var candidate = "\(stem).\(ext)"
        var n = 2
        while used.contains(candidate.lowercased()) {
            candidate = "\(stem)-\(n).\(ext)"
            n += 1
        }
        used.insert(candidate.lowercased())
        return candidate
    }

    /// Collects Markdown-referenced attachments from all pages of `card` (using edited photo IDs and file MIME types).
    public static func markdownAttachments(_ card: Card) -> [AssetRef] {
        var seen = Set<String>()
        var out: [AssetRef] = []
        for page in [card.content] + card.turnPages {
            Doc.walk(page) { node in
                let kind = node["type"]?.stringValue
                if kind == "photo", let id = node["attrs"]?["id"]?.stringValue, !id.isEmpty, seen.insert(id).inserted {
                    // Markdown embeds reference the original photo ID (`refId`), while export fetches edited render bytes (`fetchId`).
                    let edited = node["attrs"]?["edited"]?.stringValue
                    let fetchId = (edited?.isEmpty == false) ? edited! : id
                    out.append(AssetRef(refId: id, fetchId: fetchId))
                } else if kind == "file", let id = node["attrs"]?["id"]?.stringValue, !id.isEmpty, seen.insert(id).inserted {
                    let name = node["attrs"]?["name"]?.stringValue
                    let mime = node["attrs"]?["mime"]?.stringValue
                    out.append(AssetRef(
                        refId: id,
                        fetchId: id,
                        name: name?.isEmpty == false ? name : nil,
                        mime: mime?.isEmpty == false ? mime : nil
                    ))
                }
            }
        }
        return out
    }

    private static func appendLE16(_ v: UInt16, to d: inout Data) {
        withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) }
    }

    private static func appendLE32(_ v: UInt32, to d: inout Data) {
        withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) }
    }

    private static func makeZipHeaders(path: String, body: Data, offset: UInt32) throws -> (localHeader: Data, centralHeader: Data) {
        let name = Data(path.utf8)
        guard name.count <= Int(UInt16.max) else {
            throw ZipLimitError(message: "Attachment filename is too long for ZIP.")
        }
        guard body.count <= Int(UInt32.max) else {
            throw ZipLimitError(message: "An attachment exceeds the 4 GB ZIP entry limit.")
        }
        let crc = Backup.crc32(body)
        let size32 = UInt32(body.count)
        let nameLen = UInt16(name.count)

        var local = Data(capacity: 30 + name.count)
        appendLE32(0x0403_4B50, to: &local); appendLE16(20, to: &local); appendLE16(0x0800, to: &local)
        appendLE16(0, to: &local); appendLE16(0, to: &local); appendLE16(0x21, to: &local)
        appendLE32(crc, to: &local); appendLE32(size32, to: &local); appendLE32(size32, to: &local)
        appendLE16(nameLen, to: &local); appendLE16(0, to: &local)
        local.append(name)

        var central = Data(capacity: 46 + name.count)
        appendLE32(0x0201_4B50, to: &central); appendLE16(20, to: &central); appendLE16(20, to: &central)
        appendLE16(0x0800, to: &central); appendLE16(0, to: &central); appendLE16(0, to: &central); appendLE16(0x21, to: &central)
        appendLE32(crc, to: &central); appendLE32(size32, to: &central); appendLE32(size32, to: &central)
        appendLE16(nameLen, to: &central)
        appendLE16(0, to: &central); appendLE16(0, to: &central); appendLE16(0, to: &central)
        appendLE16(0, to: &central); appendLE32(0, to: &central); appendLE32(offset, to: &central)
        central.append(name)

        return (local, central)
    }

    private static func makeEndOfCentralDirectory(count: Int, centralSize: UInt32, centralOffset: UInt32) throws -> Data {
        guard count <= Int(UInt16.max) else {
            throw ZipLimitError(message: "Export exceeds the 65,535-entry ZIP limit.")
        }
        var end = Data(capacity: 22)
        appendLE32(0x0605_4B50, to: &end); appendLE16(0, to: &end); appendLE16(0, to: &end)
        appendLE16(UInt16(count), to: &end); appendLE16(UInt16(count), to: &end)
        appendLE32(centralSize, to: &end); appendLE32(centralOffset, to: &end); appendLE16(0, to: &end)
        return end
    }

    /// Packs binary entries into an uncompressed UTF-8 ZIP archive (used by `Backup.zip` and in-memory exports).
    /// Truncates gracefully at ZIP32 limits to preserve `Backup.zip`'s non-throwing signature (use `ZipFileWriter` for large media).
    public static func zipData(_ entries: [(path: String, data: Data)]) -> Data {
        var out = Data()
        var central = Data()
        var written = 0
        for entry in entries {
            guard written < Int(UInt16.max), out.count <= Int(UInt32.max) else { break }
            let projected = UInt64(out.count) + 30 + UInt64(entry.path.utf8.count) + UInt64(entry.data.count)
            guard projected <= UInt64(UInt32.max) else { break }
            guard let (local, cent) = try? makeZipHeaders(path: entry.path, body: entry.data, offset: UInt32(out.count)) else { continue }
            out.append(local)
            out.append(entry.data)
            central.append(cent)
            written += 1
        }
        let start = UInt32(min(out.count, Int(UInt32.max)))
        let centralLen = UInt32(min(central.count, Int(UInt32.max)))
        out.append(central)
        if let eocd = try? makeEndOfCentralDirectory(count: written, centralSize: centralLen, centralOffset: start) {
            out.append(eocd)
        }
        return out
    }

    private static func renderCardMarkdown(index: CardIndex, card: Card, assetMap: [String: String]) -> String {
        var front = ["id: \(card.id)", "type: \(card.type.rawValue)", "title: \(Backup.yaml(card.title))"]
        if card.template { front.append("template: true") }
        if card.type == .todo {
            front.append("status: \(card.isDone ? "done" : "open")")
            if let s = card.start { front.append("start: \(s)") }
            if let d = card.due {
                front.append("due: \(d)")
                if let t = card.dueTime { front.append("time: \"\(t)\"") }
                if let r = card.repeat { front.append("repeat: \(r.word)") }
            }
        }
        let tags = index.resolveTags(card.tags)
        if !tags.isEmpty { front.append("tags: [\(tags.map { Backup.yaml($0.title) }.joined(separator: ", "))]") }
        front.append("created: \(Backup.iso(card.createdAt))")
        front.append("updated: \(Backup.iso(card.updatedAt))")

        let pages = card.turnPages.enumerated().map { "\n\n## Page \($0.offset + 2)\n\n" + Markdown.from($0.element, title: index.titleOf) }.joined()
        let entries = card.isStack ? index.stackEntries(card) : []
        let stacked = entries.isEmpty ? "" : "\n\n## In this stack\n\n" + entries.enumerated().map { "\($0.offset + 1). [[\(index.linkTitle($0.element.id, fallback: $0.element.displayTitle))]]" }.joined(separator: "\n")
        var body = Markdown.from(card.content, title: index.titleOf) + pages + stacked

        if !assetMap.isEmpty {
            let ns = body as NSString
            let matches = attachLinkRe.matches(in: body, range: NSRange(location: 0, length: ns.length))
            for m in matches.reversed() {
                let id = ns.substring(with: m.range(at: 1))
                if let file = assetMap[id] {
                    let encoded = (file.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? file)
                        .replacingOccurrences(of: "(", with: "%28")
                        .replacingOccurrences(of: ")", with: "%29")
                        .replacingOccurrences(of: "#", with: "%23")
                    body = (body as NSString).replacingCharacters(in: m.range, with: "(../assets/\(encoded))")
                }
            }
        }

        let titleHeading = card.title.isEmpty ? card.displayTitle : card.title
        return "---\n\(front.joined(separator: "\n"))\n---\n\n# \(titleHeading)\n\n\(body)\n"
    }

    /// Background actor that streams uncompressed UTF-8 ZIP entries directly to disk one entry at a time,
    /// keeping peak memory to a single attachment and keeping CRC32 + disk I/O off the main thread.
    public actor ZipFileWriter {
        private let handle: FileHandle
        private var offset: UInt64 = 0
        private var central = Data()
        private var entryCount = 0
        private var closed = false

        public init(url: URL) throws {
            FileManager.default.createFile(atPath: url.path(percentEncoded: false), contents: nil)
            self.handle = try FileHandle(forWritingTo: url)
        }

        public func add(path: String, data: Data) throws {
            guard !closed else { throw ZipLimitError(message: "ZIP archive is already closed.") }
            guard entryCount < Int(UInt16.max) else {
                throw ZipLimitError(message: "Export exceeds the 65,535-entry ZIP limit.")
            }
            guard offset <= UInt64(UInt32.max) else {
                throw ZipLimitError(message: "Export exceeds the 4 GB ZIP size limit.")
            }
            let (local, cent) = try RichExport.makeZipHeaders(path: path, body: data, offset: UInt32(offset))
            let projected = offset + UInt64(local.count) + UInt64(data.count)
            guard projected <= UInt64(UInt32.max) else {
                throw ZipLimitError(message: "Export exceeds the 4 GB ZIP size limit.")
            }
            try handle.write(contentsOf: local)
            try handle.write(contentsOf: data)
            offset = projected
            central.append(cent)
            entryCount += 1
        }

        public func finish() throws {
            guard !closed else { return }
            defer {
                closed = true
                try? handle.close()
            }
            guard offset <= UInt64(UInt32.max), central.count <= Int(UInt32.max) else {
                throw ZipLimitError(message: "Export exceeds the 4 GB ZIP size limit.")
            }
            try handle.write(contentsOf: central)
            let eocd = try RichExport.makeEndOfCentralDirectory(
                count: entryCount,
                centralSize: UInt32(central.count),
                centralOffset: UInt32(offset)
            )
            try handle.write(contentsOf: eocd)
        }

        public func close() {
            guard !closed else { return }
            closed = true
            try? handle.close()
        }
    }

    public static func nextAssetFilename(for ref: AssetRef, mime: String, data: Data, used: inout Set<String>) -> String {
        let resolvedMime = (mime == "application/octet-stream" && ref.mime != nil) ? (ref.mime ?? mime) : mime
        return assetFilename(id: ref.refId, givenName: ref.name, mime: resolvedMime, data: data, used: &used)
    }

    public static func renderMarkdownFiles(index: CardIndex, cards: [Card], assetMap: [String: String]) -> [ZipEntry] {
        let live = cards.filter { !$0.deleted && !$0.sealed }
        let folder: [CardType: String] = [.note: "notes", .todo: "todos", .tag: "tags"]
        var usedPaths = Set<String>()
        var out: [ZipEntry] = []
        for card in live {
            let base = safeName(card.title.isEmpty ? card.displayTitle : card.title)
            var path = "\(folder[card.type]!)/\(base).md"
            var n = 2
            while usedPaths.contains(path.lowercased()) {
                path = "\(folder[card.type]!)/\(base) (\(n)).md"
                n += 1
            }
            usedPaths.insert(path.lowercased())
            let md = renderCardMarkdown(index: index, card: card, assetMap: assetMap)
            out.append(ZipEntry(path: path, data: Data(md.utf8)))
        }
        return out
    }

    /// Streams a Markdown + Media `.zip` directly to disk at `url`, loading one attachment at a time so large
    /// libraries never hold all media + ZIP bytes in RAM simultaneously.
    public static func writeMarkdownMediaZip(
        to url: URL,
        index: CardIndex,
        cards: [Card],
        loadAsset: @Sendable (AssetRef, Int, Int) async -> AssetData?
    ) async throws -> MediaZipStats {
        let live = cards.filter { !$0.deleted && !$0.sealed }
        var assetMap: [String: String] = [:]
        var fetchedByBlob: [String: String] = [:]
        var usedAssets = Set<String>()

        var refs: [AssetRef] = []
        var seenIds = Set<String>()
        for card in live {
            for ref in markdownAttachments(card) where seenIds.insert(ref.refId).inserted {
                refs.append(ref)
            }
        }

        let writer = try ZipFileWriter(url: url)
        do {
            for (idx, ref) in refs.enumerated() {
                if let reused = fetchedByBlob[ref.fetchId] {
                    assetMap[ref.refId] = reused
                    continue
                }
                guard let asset = await loadAsset(ref, idx + 1, refs.count), !asset.data.isEmpty else { continue }
                let resolvedRef = AssetRef(refId: ref.refId, fetchId: ref.fetchId, name: asset.name ?? ref.name, mime: ref.mime)
                let fname = nextAssetFilename(for: resolvedRef, mime: asset.mime, data: asset.data, used: &usedAssets)
                try await writer.add(path: "assets/\(fname)", data: asset.data)
                fetchedByBlob[ref.fetchId] = fname
                assetMap[ref.refId] = fname
            }
            for file in renderMarkdownFiles(index: index, cards: live, assetMap: assetMap) {
                try await writer.add(path: file.path, data: file.data)
            }
            try await writer.finish()
        } catch {
            await writer.close()
            throw error
        }

        return MediaZipStats(cardCount: live.count, assetCount: fetchedByBlob.count)
    }

    public static func markdownMediaZip(
        index: CardIndex,
        cards: [Card],
        assets: [String: AssetData] = [:]
    ) -> MediaZipResult {
        let live = cards.filter { !$0.deleted && !$0.sealed }
        var assetMap: [String: String] = [:]
        var fetchedByBlob: [String: String] = [:]
        var usedAssets = Set<String>()
        var zipEntries: [(path: String, data: Data)] = []

        var wantedRefs: [AssetRef] = []
        var seenIds = Set<String>()
        for card in live {
            for ref in markdownAttachments(card) where seenIds.insert(ref.refId).inserted {
                wantedRefs.append(ref)
            }
        }
        for ref in wantedRefs {
            if let reused = fetchedByBlob[ref.fetchId] {
                assetMap[ref.refId] = reused
                continue
            }
            guard let asset = assets[ref.fetchId] ?? assets[ref.refId], !asset.data.isEmpty else { continue }
            let resolvedRef = AssetRef(refId: ref.refId, fetchId: ref.fetchId, name: asset.name ?? ref.name, mime: ref.mime)
            let fname = nextAssetFilename(for: resolvedRef, mime: asset.mime, data: asset.data, used: &usedAssets)
            zipEntries.append(("assets/\(fname)", asset.data))
            fetchedByBlob[ref.fetchId] = fname
            assetMap[ref.refId] = fname
        }

        for file in renderMarkdownFiles(index: index, cards: live, assetMap: assetMap) {
            zipEntries.append((file.path, file.data))
        }

        return MediaZipResult(zipData: zipData(zipEntries), cardCount: live.count, assetCount: fetchedByBlob.count)
    }

    // MARK: Outgoing RFC 5545 .ics calendar export

    private static func escapeIcs(_ raw: String) -> String {
        raw.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\r\n", with: "\\n")
            .replacingOccurrences(of: "\r", with: "\\n")
            .replacingOccurrences(of: "\n", with: "\\n")
            .replacingOccurrences(of: ";", with: "\\;")
            .replacingOccurrences(of: ",", with: "\\,")
    }

    private static func foldIcsLine(_ line: String) -> String {
        if line.utf8.count <= 75 { return line }
        var out: [String] = []
        var cur = ""
        var curBytes = 0
        for ch in line {
            let b = String(ch).utf8.count
            if curBytes + b > 75 && !cur.isEmpty {
                out.append(cur)
                cur = " \(ch)"
                curBytes = 1 + b
            } else {
                cur.append(ch)
                curBytes += b
            }
        }
        if !cur.isEmpty { out.append(cur) }
        return out.joined(separator: "\r\n")
    }

    private static func shiftDateKey(_ dateKey: String, deltaDays: Int) -> String {
        let parts = dateKey.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return dateKey }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        guard let base = cal.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2])),
              let shifted = cal.date(byAdding: .day, value: deltaDays, to: base) else { return dateKey }
        let c = cal.dateComponents([.year, .month, .day], from: shifted)
        return String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
    }

    private static func addOneHour(dateKey: String, timeKey: String) -> (String, String) {
        let parts = timeKey.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2 else { return (dateKey, timeKey) }
        if parts[0] < 23 {
            return (dateKey, String(format: "%02d:%02d", parts[0] + 1, parts[1]))
        }
        return (shiftDateKey(dateKey, deltaDays: 1), String(format: "00:%02d", parts[1]))
    }

    private static func icsUtcStamp(_ ms: Int64) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        let c = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: Date(ms: ms))
        return String(format: "%04d%02d%02dT%02d%02d%02dZ", c.year!, c.month!, c.day!, c.hour!, c.minute!, c.second!)
    }

    public static func todosToIcs(
        cards: [Card],
        calendarName: String = "Notes Todos",
        includeDone: Bool = false,
        now: Int64 = Repository.milliseconds(),
        titleOf: ((String, String) -> String)? = nil
    ) -> String {
        let trimmedName = calendarName.trimmingCharacters(in: .whitespacesAndNewlines)
        let calName = trimmedName.isEmpty ? "Notes Todos" : trimmedName
        var lines = [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Notes App//Todos//EN",
            "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH",
            "X-WR-CALNAME:\(escapeIcs(calName))",
        ]
        let dated = cards
            .filter { $0.type == .todo && !$0.deleted && !$0.archived && !$0.template && !$0.sealed && !($0.due ?? "").isEmpty && (includeDone || !$0.isDone) }
            .sorted { ($0.due ?? "") < ($1.due ?? "") }

        for card in dated {
            guard let due = card.due, DateKey.isKey(due) else { continue }
            let start = (card.start.flatMap { DateKey.isKey($0) && $0 <= due ? $0 : nil }) ?? due
            let body = Doc.plainText(card.content, titleOf: titleOf).trimmingCharacters(in: .whitespacesAndNewlines)
            let firstLine = body.split(separator: "\n", maxSplits: 1).first.map(String.init)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let rawSummary = card.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? (firstLine.isEmpty ? "Untitled todo" : firstLine) : card.title.trimmingCharacters(in: .whitespacesAndNewlines)
            let summary = String(rawSummary.prefix(200))
            let safeUid = card.id.replacing(/[\r\n\s]+/, with: "-")

            lines.append("BEGIN:VEVENT")
            lines.append("UID:\(safeUid)@notes-app")
            lines.append("DTSTAMP:\(icsUtcStamp(card.updatedAt > 0 ? card.updatedAt : now))")
            if let dueTime = card.dueTime, TimeKey.isKey(dueTime), start == due {
                let (endD, endT) = addOneHour(dateKey: due, timeKey: dueTime)
                lines.append("DTSTART:\(start.replacingOccurrences(of: "-", with: ""))T\(dueTime.replacingOccurrences(of: ":", with: ""))00")
                lines.append("DTEND:\(endD.replacingOccurrences(of: "-", with: ""))T\(endT.replacingOccurrences(of: ":", with: ""))00")
            } else {
                let exclusiveEnd = shiftDateKey(due, deltaDays: 1)
                lines.append("DTSTART;VALUE=DATE:\(start.replacingOccurrences(of: "-", with: ""))")
                lines.append("DTEND;VALUE=DATE:\(exclusiveEnd.replacingOccurrences(of: "-", with: ""))")
            }
            lines.append("SUMMARY:\(escapeIcs(card.isDone ? "✓ \(summary)" : summary))")
            if !body.isEmpty { lines.append("DESCRIPTION:\(escapeIcs(String(body.prefix(4000))))") }
            // RFC 5545 §3.8.1.11: VEVENT allows TENTATIVE | CONFIRMED | CANCELLED (not COMPLETED).
            lines.append("STATUS:CONFIRMED")
            lines.append("END:VEVENT")
        }
        lines.append("END:VCALENDAR")
        return lines.map(foldIcsLine).joined(separator: "\r\n") + "\r\n"
    }

    // MARK: Printable HTML

    private static func escapeHtml(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&#39;")
    }

    private static func renderInlineHtml(_ nodes: [JSONValue]?, index: CardIndex) -> String {
        (nodes ?? []).map { node in
            switch node["type"]?.stringValue {
            case "hardBreak":
                return "<br/>"
            case "cardLink":
                let id = node["attrs"]?["id"]?.stringValue ?? ""
                let label = node["attrs"]?["label"]?.stringValue ?? ""
                return "<span class=\"chip\">\(escapeHtml(index.linkTitle(id, fallback: label)))</span>"
            case "text":
                var html = escapeHtml(node["text"]?.stringValue ?? "")
                for mark in node["marks"]?.arrayValue ?? [] {
                    switch mark["type"]?.stringValue {
                    case "code": html = "<code>\(html)</code>"
                    case "bold": html = "<strong>\(html)</strong>"
                    case "italic": html = "<em>\(html)</em>"
                    case "strike": html = "<del>\(html)</del>"
                    case "link":
                        if let href = mark["attrs"]?["href"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) {
                            let lower = href.lowercased()
                            if lower.hasPrefix("http://") || lower.hasPrefix("https://") || lower.hasPrefix("mailto:") {
                                html = "<a href=\"\(escapeHtml(href))\">\(html)</a>"
                            }
                        }
                    default: break
                    }
                }
                return html
            default:
                return ""
            }
        }.joined()
    }

    private static func renderBlocksHtml(_ nodes: [JSONValue]?, index: CardIndex) -> String {
        (nodes ?? []).compactMap { node -> String? in
            switch node["type"]?.stringValue {
            case "paragraph":
                let inner = renderInlineHtml(node["content"]?.arrayValue, index: index)
                return inner.isEmpty ? nil : "<p>\(inner)</p>"
            case "heading":
                let lvl = min(6, max(1, Int(node["attrs"]?["level"]?.intValue ?? 2)))
                return "<h\(lvl)>\(renderInlineHtml(node["content"]?.arrayValue, index: index))</h\(lvl)>"
            case "bulletList":
                let items = (node["content"]?.arrayValue ?? []).map { "<li>\(renderBlocksHtml($0["content"]?.arrayValue, index: index))</li>" }.joined()
                return "<ul>\(items)</ul>"
            case "orderedList":
                let items = (node["content"]?.arrayValue ?? []).map { "<li>\(renderBlocksHtml($0["content"]?.arrayValue, index: index))</li>" }.joined()
                return "<ol>\(items)</ol>"
            case "taskList":
                let items = (node["content"]?.arrayValue ?? []).map { li in
                    let checked = li["attrs"]?["checked"]?.boolValue == true
                    return "<li>\(checked ? "☑" : "☐") \(renderBlocksHtml(li["content"]?.arrayValue, index: index))</li>"
                }.joined()
                return "<ul class=\"tasks\">\(items)</ul>"
            case "blockquote":
                return "<blockquote>\(renderBlocksHtml(node["content"]?.arrayValue, index: index))</blockquote>"
            case "codeBlock":
                let code = (node["content"]?.arrayValue ?? []).compactMap { $0["text"]?.stringValue }.joined()
                return "<pre><code>\(escapeHtml(code))</code></pre>"
            case "photo":
                let alt = escapeHtml(node["attrs"]?["alt"]?.stringValue ?? "Photo")
                return "<p class=\"muted\">[Photo: \(alt)]</p>"
            case "file":
                let name = escapeHtml(node["attrs"]?["name"]?.stringValue ?? "Attachment")
                let transcript = (node["attrs"]?["transcript"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                return "<p class=\"muted\">📎 \(name)</p>" + (transcript.isEmpty ? "" : "<blockquote>\(escapeHtml(transcript))</blockquote>")
            case "horizontalRule":
                return "<hr/>"
            default:
                let inner = renderInlineHtml(node["content"]?.arrayValue, index: index)
                return inner.isEmpty ? nil : inner
            }
        }.joined(separator: "\n")
    }

    public static func cardsToPrintableHtml(index: CardIndex, cards: [Card], title: String = "Notes Export") -> String {
        let live = cards.filter { !$0.deleted && !$0.sealed && $0.type != .tag }
        let sections = live.map { card -> String in
            let tags = index.resolveTags(card.tags)
            var meta: [String] = []
            if card.type == .todo {
                meta.append(card.isDone ? "Done" : "Todo")
                if let due = card.due { meta.append("Due \(due)\(card.dueTime.map { " \($0)" } ?? "")") }
            }
            meta.append(String(Backup.iso(card.createdAt).prefix(10)))
            let tagHtml = tags.map { "<span class=\"tag\">#\(escapeHtml($0.title))</span>" }.joined(separator: " ")
            let pages = ([card.content] + card.turnPages).enumerated().map { idx, page in
                (idx > 0 ? "<div class=\"page-sep\">Page \(idx + 1)</div>" : "") + renderBlocksHtml(page["content"]?.arrayValue, index: index)
            }.joined(separator: "\n")
            let heading = card.title.isEmpty ? card.displayTitle : card.title
            return "<article class=\"entry\"><header><h2>\(escapeHtml(heading))</h2><div class=\"meta\">\(escapeHtml(meta.joined(separator: " · "))) \(tagHtml)</div></header><div class=\"body\">\(pages)</div></article>"
        }.joined(separator: "\n")

        return """
        <!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>\(escapeHtml(title))</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1c1b18; background: #fff; max-width: 760px; margin: 0 auto; padding: 32px 24px; line-height: 1.6; }
          h1 { font-size: 1.75rem; margin: 0 0 8px; }
          .subtitle { color: #6b675f; font-size: 0.9rem; margin-bottom: 28px; }
          .entry { border-top: 1px solid #e6e2d8; padding: 20px 0; break-inside: avoid; }
          .entry h2 { font-size: 1.25rem; margin: 0 0 6px; }
          .meta { color: #6b675f; font-size: 0.85rem; margin-bottom: 12px; display: flex; flex-wrap: wrap; gap: 6px; }
          .tag, .chip { background: #f3efe6; color: #4a463f; padding: 1px 8px; border-radius: 999px; font-size: 0.8rem; }
          blockquote { border-left: 3px solid #d4cfc4; margin: 12px 0; padding: 4px 14px; color: #4a463f; }
          pre { background: #f6f4ef; padding: 12px; border-radius: 8px; overflow-x: auto; }
          .tasks { list-style: none; padding-left: 4px; }
          .muted { color: #7a766d; font-size: 0.9rem; }
        </style>
        </head>
        <body>
          <h1>\(escapeHtml(title))</h1>
          <div class="subtitle">\(live.count) \(live.count == 1 ? "entry" : "entries")</div>
          \(sections)
        </body>
        </html>
        """
    }
}
