import Foundation

// MARK: - 1. Outgoing text & entity formatting (port of src/telegram/toTelegram.ts)

public struct TelegramEntity: Sendable, Hashable {
    public var type: String
    public var offset: Int
    public var length: Int
    public var url: String?
    public var language: String?

    public init(type: String, offset: Int, length: Int, url: String? = nil, language: String? = nil) {
        self.type = type
        self.offset = offset
        self.length = length
        self.url = url
        self.language = language
    }
}

public struct TelegramText: Sendable, Hashable {
    public var text: String
    public var entities: [TelegramEntity]

    public init(text: String, entities: [TelegramEntity]) {
        self.text = text
        self.entities = entities
    }
}

public enum TelegramToText {
    /// Stand-in line written for a photo/file not yet downloaded or over 100 MB.
    nonisolated(unsafe) public static let standInPattern = /^📎 .+ \((in Telegram|over 100 MB, in Telegram|not in the export)\)$/

    private static let marks: [String: String] = [
        "bold": "messageEntityBold",
        "italic": "messageEntityItalic",
        "underline": "messageEntityUnderline",
        "strike": "messageEntityStrike",
        "code": "messageEntityCode",
        "hidden": "messageEntitySpoiler",
    ]

    private static func textIn(_ node: JSONValue) -> String {
        if node["type"]?.stringValue == "text" { return node["text"]?.stringValue ?? "" }
        return (node["content"]?.arrayValue ?? []).map(textIn).joined()
    }

    /// Converts a Card's content into Telegram plain text + UTF-16 entity offsets matching `toTelegram.ts`.
    public static func fromCard(_ card: Card) -> TelegramText {
        var text = ""
        var utf16Len = 0
        var entities: [TelegramEntity] = []

        func append(_ s: String) {
            text += s
            utf16Len += s.utf16.count
        }

        func newLine() {
            if !text.isEmpty { append("\n") }
        }

        func inline(_ nodes: [JSONValue], extra: [String] = []) {
            for n in nodes {
                let kind = n["type"]?.stringValue
                if kind == "hardBreak" {
                    append("\n")
                    continue
                }
                if kind != "text" {
                    if let children = n["content"]?.arrayValue {
                        inline(children, extra: extra)
                    } else if let label = n["attrs"]?["label"]?.stringValue {
                        append(label)
                    }
                    continue
                }
                guard let t = n["text"]?.stringValue, !t.isEmpty else { continue }
                let offset = utf16Len
                let len = t.utf16.count
                append(t)
                for k in extra { entities.append(TelegramEntity(type: k, offset: offset, length: len)) }
                for m in n["marks"]?.arrayValue ?? [] {
                    guard let mType = m["type"]?.stringValue else { continue }
                    if let mapped = marks[mType] {
                        entities.append(TelegramEntity(type: mapped, offset: offset, length: len))
                    } else if mType == "link", let href = m["attrs"]?["href"]?.stringValue, !href.isEmpty {
                        if href != t && href != "https://\(t)" && href != "http://\(t)" {
                            entities.append(TelegramEntity(type: "messageEntityTextUrl", offset: offset, length: len, url: href))
                        }
                    }
                }
            }
        }

        func block(_ node: JSONValue, prefix: String = "", extra: [String] = []) {
            let kind = node["type"]?.stringValue
            let children = node["content"]?.arrayValue ?? []
            switch kind {
            case "paragraph":
                if textIn(node).wholeMatch(of: standInPattern) != nil { return }
                newLine()
                append(prefix)
                inline(children, extra: extra)
            case "heading":
                newLine()
                append(prefix)
                inline(children, extra: extra + ["messageEntityBold"])
            case "codeBlock":
                newLine()
                let offset = utf16Len
                let code = textIn(node)
                append(code)
                if !code.isEmpty {
                    let lang = node["attrs"]?["language"]?.stringValue ?? ""
                    entities.append(TelegramEntity(type: "messageEntityPre", offset: offset, length: code.utf16.count, language: lang))
                }
            case "blockquote":
                newLine()
                let start = utf16Len
                var first = true
                for child in children {
                    if first && child["type"]?.stringValue == "paragraph" {
                        inline(child["content"]?.arrayValue ?? [], extra: extra)
                    } else {
                        block(child, prefix: "", extra: extra)
                    }
                    first = false
                }
                if utf16Len > start {
                    entities.append(TelegramEntity(type: "messageEntityBlockquote", offset: start, length: utf16Len - start))
                }
            case "bulletList", "orderedList", "taskList":
                var n = Int(node["attrs"]?["start"]?.intValue ?? 1)
                for item in children {
                    let mark: String
                    if kind == "bulletList" { mark = "• " }
                    else if kind == "orderedList" { mark = "\(n). "; n += 1 }
                    else { mark = item["attrs"]?["checked"]?.boolValue == true ? "☑ " : "☐ " }
                    for (i, child) in (item["content"]?.arrayValue ?? []).enumerated() {
                        block(child, prefix: i == 0 ? prefix + mark : prefix + "   ", extra: extra)
                    }
                }
            default:
                let hasInline = children.contains { let ct = $0["type"]?.stringValue; return ct == "text" || ct == "hardBreak" }
                if hasInline {
                    newLine()
                    inline(children, extra: extra)
                } else {
                    for child in children where child["content"] != nil {
                        block(child, prefix: prefix, extra: extra)
                    }
                }
            }
        }

        if card.type == .todo {
            append(card.isDone ? "☑ " : "☐ ")
            append(card.title)
        }
        for node in card.content["content"]?.arrayValue ?? [] {
            block(node)
        }

        var trimmed = text
        while let last = trimmed.last, last.isWhitespace { trimmed.removeLast() }
        let maxLen = trimmed.utf16.count
        let clamped: [TelegramEntity] = entities.compactMap { e in
            guard e.offset < maxLen else { return nil }
            let len = min(e.length, maxLen - e.offset)
            guard len > 0 else { return nil }
            return TelegramEntity(type: e.type, offset: e.offset, length: len, url: e.url, language: e.language)
        }
        let origEntities = mergeEntities(clamped)

        // When sent with "Translate on send", external Telegram recipients don't have our app's native bilingual UI,
        // so send the translated text on top with the original quoted neatly underneath (when it still matches & fits).
        if let sentTr = card.sentTranslation, !trimmed.isEmpty,
           let origPieces = TranslationCore.extractCardTranslationPieces(card),
           let valid = TranslationCore.validSentTranslation(sentTr, pieces: origPieces) {
            let trTitle = valid.pieces.first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let trBody = valid.pieces.dropFirst().filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            let trLines: [String]
            if card.type == .todo {
                trLines = ["\(card.isDone ? "☑" : "☐") \(trTitle.isEmpty ? card.title.trimmingCharacters(in: .whitespacesAndNewlines) : trTitle)"] + trBody
            } else {
                trLines = (trTitle.isEmpty ? [] : [trTitle]) + trBody
            }
            var trText = trLines.joined(separator: "\n")
            while let last = trText.last, last.isWhitespace { trText.removeLast() }
            if !trText.isEmpty && trText != trimmed {
                let combined = "\(trText)\n\(trimmed)"
                if combined.utf16.count <= 4096 {
                    let shift = trText.utf16.count + 1
                    let shifted = origEntities.map { TelegramEntity(type: $0.type, offset: $0.offset + shift, length: $0.length, url: $0.url, language: $0.language) }
                    let quote = TelegramEntity(type: "messageEntityBlockquote", offset: shift, length: trimmed.utf16.count)
                    return TelegramText(text: combined, entities: mergeEntities(shifted + [quote]))
                }
                return TelegramText(text: trText, entities: [])
            }
        }

        return TelegramText(text: trimmed, entities: origEntities)
    }

    private static func mergeEntities(_ entities: [TelegramEntity]) -> [TelegramEntity] {
        let sorted = entities.sorted { a, b in
            if a.type != b.type { return a.type < b.type }
            return a.offset < b.offset
        }
        var out: [TelegramEntity] = []
        for e in sorted {
            if let last = out.last,
               last.type == e.type,
               e.offset <= last.offset + last.length,
               last.url == e.url,
               e.type != "messageEntityPre",
               e.type != "messageEntityBlockquote" {
                let end = max(last.offset + last.length, e.offset + e.length)
                out[out.count - 1].length = end - last.offset
            } else {
                out.append(e)
            }
        }
        return out.sorted { a, b in
            if a.offset != b.offset { return a.offset < b.offset }
            return a.length > b.length
        }
    }

    /// Stable 64-bit hash over UTF-16 code units (16 hex chars) matching web's `toTelegram.ts`.
    public static func hash(_ s: String) -> String {
        var a: UInt32 = 0x811c9dc5
        var b: UInt32 = 0x01000193 ^ 0x5bd1e995
        for u in s.utf16 {
            let c = UInt32(u)
            a = (a ^ c) &* 0x01000193
            b = ((b ^ c) &* 0x5bd1e995) ^ (b >> 15)
        }
        return String(format: "%08x%08x", a, b)
    }

    public static func textKey(_ t: TelegramText) -> String {
        var key = t.text + "\0"
        for e in t.entities {
            key += "\(e.type):\(e.offset):\(e.length)"
            if let u = e.url { key += ":\(u)" }
            if let l = e.language { key += ":\(l)" }
            key += ";"
        }
        return hash(key)
    }

    public static func myReactions(_ reactions: [String: [String]], me: String) -> [String] {
        reactions.filter { $0.value.contains(me) }.map(\.key).sorted()
    }

    /// Deterministic 64-bit `random_id` from a card ID or suffixed seed (`"<cardId>:text"`, `"<cardId>:0"`)
    /// so retries never double-send and sub-messages never collide with the primary card ID.
    public static func randomId(_ seed: String) -> Int64 {
        let chosen: String
        if seed.contains(":") {
            chosen = hash(seed)
        } else {
            let hex = seed.lowercased().filter { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
            chosen = hex.count >= 16 ? String(hex.prefix(16)) : hash(seed)
        }
        return Int64(bitPattern: UInt64(chosen, radix: 16) ?? 0)
    }
}

// MARK: - 2. On-screen-first 4-way coming media queue (port of src/telegram/fileOrder.ts)

public enum TelegramFileOrder {
    public static let downloadsAtOnce = 4
    public static let askAtOnce = 8
    public static let wantedForMs: Int64 = 60_000

    public struct Want: Sendable, Equatable {
        public var chatId: String
        public var ids: [Int64]
        public var at: Int64
        public init(chatId: String, ids: [Int64], at: Int64) {
            self.chatId = chatId
            self.ids = ids
            self.at = at
        }
    }

    public struct Pick: Sendable, Equatable {
        public var chatId: String
        public var ids: [Int64]
        public var onScreen: Bool
        public init(chatId: String, ids: [Int64], onScreen: Bool) {
            self.chatId = chatId
            self.ids = ids
            self.onScreen = onScreen
        }
    }

    public static func fileKey(chatId: String, msgId: Int64) -> String { "\(chatId):\(msgId)" }

    /// Picks the next batch to download (on-screen first, then newest across chats); requires `coming` sorted descending.
    public static func nextFiles(
        coming: [String: [Int64]],
        want: Want?,
        now: Int64,
        busyByChat: [String: Set<Int64>] = [:],
        pendingByChat: [String: Set<Int64>]
    ) -> Pick? {
        if let want, now - want.at < wantedForMs, coming[want.chatId] != nil, let pending = pendingByChat[want.chatId] {
            let chatBusy = busyByChat[want.chatId]
            var onScreen: [Int64] = []
            onScreen.reserveCapacity(min(want.ids.count, askAtOnce))
            for id in want.ids {
                if pending.contains(id), chatBusy?.contains(id) != true {
                    onScreen.append(id)
                    if onScreen.count == askAtOnce { break }
                }
            }
            if !onScreen.isEmpty {
                return Pick(chatId: want.chatId, ids: onScreen, onScreen: true)
            }
        }
        var best: (chatId: String, ids: [Int64], top: Int64)?
        for chatId in coming.keys.sorted() {
            guard let ids = coming[chatId], !ids.isEmpty else { continue }
            let chatBusy = busyByChat[chatId]
            var picked: [Int64] = []
            for id in ids {
                if chatBusy?.contains(id) == true { continue }
                if picked.isEmpty {
                    if let best, id <= best.top { break }
                    picked.reserveCapacity(askAtOnce)
                }
                picked.append(id)
                if picked.count == askAtOnce { break }
            }
            if let top = picked.first {
                best = (chatId, picked, top)
            }
        }
        guard let best else { return nil }
        return Pick(chatId: best.chatId, ids: best.ids, onScreen: false)
    }
}

// MARK: - 3. Layer 236 Type Language (TL) Codec

public enum TlValue: Sendable, Hashable {
    case int(Int32)
    case long(Int64)
    case double(Double)
    case bool(Bool)
    case string(String)
    case bytes(Data)
    case vector([TlValue])
    case object(TlObject)
    case null

    public var intValue: Int32? {
        switch self {
        case .int(let i): return i
        case .long(let l): return Int32(truncatingIfNeeded: l)
        default: return nil
        }
    }

    public var longValue: Int64? {
        switch self {
        case .long(let l): return l
        case .int(let i): return Int64(i)
        default: return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .double(let d): return d
        case .int(let i): return Double(i)
        case .long(let l): return Double(l)
        default: return nil
        }
    }

    public var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var bytesValue: Data? {
        if case .bytes(let d) = self { return d }
        return nil
    }

    public var vectorValue: [TlValue]? {
        if case .vector(let a) = self { return a }
        return nil
    }

    public var objectValue: TlObject? {
        if case .object(let o) = self { return o }
        return nil
    }
}

public struct TlObject: Sendable, Hashable {
    public var name: String
    public var fields: [String: TlValue]

    public init(_ name: String, _ fields: [String: TlValue] = [:]) {
        self.name = name
        self.fields = fields
    }

    public func int(_ k: String) -> Int32? { fields[k]?.intValue }
    public func long(_ k: String) -> Int64? { fields[k]?.longValue }
    public func double(_ k: String) -> Double? { fields[k]?.doubleValue }
    public func bool(_ k: String) -> Bool { fields[k]?.boolValue ?? false }
    public func str(_ k: String) -> String? { fields[k]?.stringValue }
    public func bytes(_ k: String) -> Data? { fields[k]?.bytesValue }
    public func obj(_ k: String) -> TlObject? { fields[k]?.objectValue }
    public func list(_ k: String) -> [TlValue] { fields[k]?.vectorValue ?? [] }
    public func objects(_ k: String) -> [TlObject] { list(k).compactMap(\.objectValue) }
}

/// Errors from encoding or decoding TL objects against the schema.
public enum TlSchemaError: LocalizedError, Sendable {
    case invalidSchemaJSON
    case unknownConstructor(String)
    case unknownConstructorId(Int32)
    case expectedObjectOrBytes(type: String)
    case expectedObject(type: String)
    case unexpectedEOF(reading: String)
    case gunzipFailed
    case expectedVector

    public var errorDescription: String? {
        switch self {
        case .invalidSchemaJSON: "Invalid TL schema JSON."
        case .unknownConstructor(let name): "Unknown TL constructor \(name)"
        case .unknownConstructorId(let id): String(format: "Unknown TL constructor 0x%08x", UInt32(bitPattern: id))
        case .expectedObjectOrBytes(let type): "Expected object or raw bytes for \(type)"
        case .expectedObject(let type): "Expected TlObject for \(type)"
        case .unexpectedEOF(let what): "Unexpected EOF reading \(what)"
        case .gunzipFailed: "Failed to gunzip TL payload"
        case .expectedVector: "Expected TL vector"
        }
    }
}

public final class TlSchema: Sendable {
    public struct Arg: Sendable {
        public let name: String
        public let type: String
        public let flagField: String?
        public let flagBit: Int
        public let isVector: Bool
        public let isBareVector: Bool
        public let isBareType: Bool
        public let bareCtorId: Int32
    }

    public struct Def: Sendable {
        public let id: Int32
        public let name: String
        public let args: [Arg]
    }

    public static let vectorId: Int32 = 0x1cb5c415
    public static let boolTrueId: Int32 = Int32(bitPattern: 0x997275b5)
    public static let boolFalseId: Int32 = Int32(bitPattern: 0xbc799737)
    public static let gzipPackedId: Int32 = 0x3072cfa1
    public static let msgContainerId: Int32 = 0x73f1f8dc
    public static let rpcResultId: Int32 = Int32(bitPattern: 0xf35c6d01)

    public let layer: Int
    public let byId: [Int32: Def]
    public let byName: [String: Def]

    public static let shared: TlSchema = {
        guard let url = Bundle.module.url(forResource: "telegram-tl-236", withExtension: "json.gz"),
              let gz = try? Data(contentsOf: url),
              let plain = StickerFile.gunzip(gz, maxBytes: 8 * 1024 * 1024),
              let schema = try? TlSchema(jsonData: plain) else {
            return TlSchema(layer: 236, defs: [])
        }
        return schema
    }()

    /// Supplemental Layer-236 definitions if any are missing from `telegram-tl-236.json.gz`.
    private static let supplementalDefs: [Def] = []

    public init(layer: Int, defs: [Def]) {
        self.layer = layer
        var idMap: [Int32: Def] = [:]
        var nameMap: [String: Def] = [:]
        for d in defs {
            idMap[d.id] = d
            nameMap[d.name] = d
        }
        for d in Self.supplementalDefs where nameMap[d.name] == nil {
            idMap[d.id] = d
            nameMap[d.name] = d
        }
        self.byId = idMap
        self.byName = nameMap
    }

    public convenience init(jsonData: Data) throws {
        guard let root = try JSONSerialization.jsonObject(with: jsonData) as? [String: Any] else {
            throw TlSchemaError.invalidSchemaJSON
        }
        let layer = (root["layer"] as? NSNumber)?.intValue ?? 236
        let rawEntries = (root["entries"] as? [[Any]]) ?? []

        var ctorIdByName: [String: Int32] = [:]
        for e in rawEntries {
            guard e.count >= 2, let rawId = (e[0] as? NSNumber)?.uint64Value, let name = e[1] as? String else { continue }
            ctorIdByName[name] = Int32(truncatingIfNeeded: rawId)
        }

        var defs: [Def] = []
        defs.reserveCapacity(rawEntries.count)
        for e in rawEntries {
            guard e.count >= 3,
                  let rawId = (e[0] as? NSNumber)?.uint64Value,
                  let name = e[1] as? String,
                  let rawArgs = e[2] as? [[Any]] else { continue }
            let id = Int32(truncatingIfNeeded: rawId)
            var args: [Arg] = []
            for a in rawArgs {
                guard a.count >= 5,
                      let argName = a[0] as? String,
                      let rawType = a[1] as? String else { continue }
                let flagSpec = a[2] as? String
                let vecFlag = (a[3] as? NSNumber)?.intValue ?? 0
                let bareFlag = (a[4] as? NSNumber)?.intValue ?? 0
                var flagField: String? = nil
                var flagBit = 0
                if let fs = flagSpec, let dot = fs.firstIndex(of: ".") {
                    flagField = String(fs[..<dot])
                    flagBit = Int(fs[fs.index(after: dot)...]) ?? 0
                }
                let isVector = vecFlag != 0
                let isBareVector = vecFlag == 2
                let isBareType = bareFlag != 0
                let bareCtor = isBareType ? (ctorIdByName[rawType] ?? 0) : 0
                args.append(Arg(
                    name: argName, type: rawType, flagField: flagField, flagBit: flagBit,
                    isVector: isVector, isBareVector: isBareVector, isBareType: isBareType, bareCtorId: bareCtor
                ))
            }
            defs.append(Def(id: id, name: name, args: args))
        }
        self.init(layer: layer, defs: defs)
    }

    public func encode(_ obj: TlObject) throws -> Data {
        var out = Data()
        try writeObject(obj, into: &out)
        return out
    }

    public func decode(_ data: Data) throws -> TlValue {
        var offset = 0
        return try readObject(from: data, offset: &offset, expectedCtorId: nil)
    }

    // MARK: Writer

    private func writeInt(_ v: Int32, into out: inout Data) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { out.append(contentsOf: $0) }
    }

    private func writeLong(_ v: Int64, into out: inout Data) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { out.append(contentsOf: $0) }
    }

    private func writeDouble(_ v: Double, into out: inout Data) {
        var le = v.bitPattern.littleEndian
        withUnsafeBytes(of: &le) { out.append(contentsOf: $0) }
    }

    private func writeBytes(_ b: Data, into out: inout Data) {
        let len = b.count
        let header: Int
        if len < 254 {
            out.append(UInt8(len))
            header = 1
        } else {
            out.append(254)
            out.append(UInt8(len & 0xFF))
            out.append(UInt8((len >> 8) & 0xFF))
            out.append(UInt8((len >> 16) & 0xFF))
            header = 4
        }
        out.append(b)
        let pad = (4 - ((header + len) % 4)) % 4
        if pad > 0 { out.append(Data(count: pad)) }
    }

    public func writeObject(_ obj: TlObject, into out: inout Data, bare: Bool = false) throws {
        guard let def = byName[obj.name] else {
            throw TlSchemaError.unknownConstructor(obj.name)
        }
        if !bare { writeInt(def.id, into: &out) }

        var computedFlags: [String: Int32] = [:]
        for arg in def.args {
            guard let ff = arg.flagField else { continue }
            guard let val = obj.fields[arg.name], val != .null else { continue }
            if arg.type == "true" {
                if val.boolValue == true { computedFlags[ff, default: 0] |= Int32(1 << arg.flagBit) }
            } else {
                computedFlags[ff, default: 0] |= Int32(1 << arg.flagBit)
            }
        }

        for arg in def.args {
            if arg.type == "#" {
                let explicit = obj.fields[arg.name]?.intValue ?? 0
                writeInt(explicit | (computedFlags[arg.name] ?? 0), into: &out)
                continue
            }
            if let ff = arg.flagField {
                let mask = (obj.fields[ff]?.intValue ?? 0) | (computedFlags[ff] ?? 0)
                if (mask & Int32(1 << arg.flagBit)) == 0 { continue }
                if arg.type == "true" { continue }
            }
            let val = obj.fields[arg.name] ?? .null
            if arg.isVector {
                if !arg.isBareVector { writeInt(Self.vectorId, into: &out) }
                let items = val.vectorValue ?? []
                writeInt(Int32(items.count), into: &out)
                for item in items {
                    try writeValue(item, type: arg.type, bare: arg.isBareType, into: &out)
                }
            } else {
                try writeValue(val, type: arg.type, bare: arg.isBareType, into: &out)
            }
        }
    }

    private func writeValue(_ val: TlValue, type: String, bare: Bool, into out: inout Data) throws {
        switch type {
        case "int": writeInt(val.intValue ?? 0, into: &out)
        case "long", "int53": writeLong(val.longValue ?? 0, into: &out)
        case "double": writeDouble(val.doubleValue ?? 0, into: &out)
        case "int128":
            let d = val.bytesValue ?? Data(count: 16)
            out.append(d.prefix(16))
            if d.count < 16 { out.append(Data(count: 16 - d.count)) }
        case "int256":
            let d = val.bytesValue ?? Data(count: 32)
            out.append(d.prefix(32))
            if d.count < 32 { out.append(Data(count: 32 - d.count)) }
        case "bytes": writeBytes(val.bytesValue ?? Data(), into: &out)
        case "string": writeBytes(Data((val.stringValue ?? "").utf8), into: &out)
        case "Bool": writeInt(val.boolValue == true ? Self.boolTrueId : Self.boolFalseId, into: &out)
        case "true": break
        case "X", "!X", "Object":
            switch val {
            case .bytes(let raw): out.append(raw)
            case .object(let o): try writeObject(o, into: &out)
            default: throw TlSchemaError.expectedObjectOrBytes(type: type)
            }
        default:
            guard case .object(let o) = val else {
                throw TlSchemaError.expectedObject(type: type)
            }
            try writeObject(o, into: &out, bare: bare)
        }
    }

    // MARK: Reader

    private func readInt(from d: Data, offset: inout Int) throws -> Int32 {
        guard offset + 4 <= d.count else { throw TlSchemaError.unexpectedEOF(reading: "int") }
        let v = d.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: Int32.self) }
        offset += 4
        return Int32(littleEndian: v)
    }

    private func readLong(from d: Data, offset: inout Int) throws -> Int64 {
        guard offset + 8 <= d.count else { throw TlSchemaError.unexpectedEOF(reading: "long") }
        let v = d.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: Int64.self) }
        offset += 8
        return Int64(littleEndian: v)
    }

    private func readDouble(from d: Data, offset: inout Int) throws -> Double {
        let bits = UInt64(bitPattern: try readLong(from: d, offset: &offset))
        return Double(bitPattern: bits)
    }

    private func readRaw(from d: Data, offset: inout Int, count: Int) throws -> Data {
        guard count >= 0, offset + count <= d.count else {
            throw TlSchemaError.unexpectedEOF(reading: "\(count) bytes")
        }
        let start = d.startIndex + offset
        let end = start + count
        offset += count
        // Return a zero-copy slice when the payload dominates the buffer (e.g. upload.getFile chunks),
        // and copy small slices so long-lived metadata (like file_reference) never pins a whole frame.
        if count >= 4096 && count * 2 >= d.count {
            return d[start..<end]
        }
        return Data(d[start..<end])
    }

    private func readBytes(from d: Data, offset: inout Int) throws -> Data {
        guard offset < d.count else { throw TlSchemaError.unexpectedEOF(reading: "bytes") }
        let first = Int(d[d.startIndex + offset])
        let len: Int
        let header: Int
        if first < 254 {
            len = first
            header = 1
            offset += 1
        } else {
            guard offset + 4 <= d.count else { throw TlSchemaError.unexpectedEOF(reading: "bytes len") }
            let b1 = Int(d[d.startIndex + offset + 1])
            let b2 = Int(d[d.startIndex + offset + 2])
            let b3 = Int(d[d.startIndex + offset + 3])
            len = b1 | (b2 << 8) | (b3 << 16)
            header = 4
            offset += 4
        }
        let body = try readRaw(from: d, offset: &offset, count: len)
        let pad = (4 - ((header + len) % 4)) % 4
        offset = min(d.count, offset + pad)
        return body
    }

    public func readObject(from d: Data, offset: inout Int, expectedCtorId: Int32?) throws -> TlValue {
        let id = try expectedCtorId ?? readInt(from: d, offset: &offset)
        switch id {
        case Self.boolTrueId: return .bool(true)
        case Self.boolFalseId: return .bool(false)
        case Self.gzipPackedId:
            let packed = try readBytes(from: d, offset: &offset)
            guard let plain = StickerFile.gunzip(packed, maxBytes: 32 * 1024 * 1024) else {
                throw TlSchemaError.gunzipFailed
            }
            var inner = 0
            return try readObject(from: plain, offset: &inner, expectedCtorId: nil)
        case Self.msgContainerId:
            let count = Int(try readInt(from: d, offset: &offset))
            var msgs: [TlValue] = []
            for _ in 0..<max(0, count) {
                let msgId = try readLong(from: d, offset: &offset)
                let seqno = try readInt(from: d, offset: &offset)
                let bodyLen = Int(try readInt(from: d, offset: &offset))
                guard bodyLen >= 0, offset + bodyLen <= d.count else {
                    throw TlSchemaError.unexpectedEOF(reading: "\(bodyLen) bytes")
                }
                let start = d.startIndex + offset
                let bodyBytes = d[start..<(start + bodyLen)]
                offset += bodyLen
                var bo = 0
                let body = (try? readObject(from: bodyBytes, offset: &bo, expectedCtorId: nil)) ?? .null
                msgs.append(.object(TlObject("mt_message", ["msg_id": .long(msgId), "seqno": .int(seqno), "body": body])))
            }
            return .object(TlObject("mt_msg_container", ["messages": .vector(msgs)]))
        case Self.rpcResultId:
            let reqMsgId = try readLong(from: d, offset: &offset)
            do {
                let result = try readObject(from: d, offset: &offset, expectedCtorId: nil)
                return .object(TlObject("mt_rpc_result", ["req_msg_id": .long(reqMsgId), "result": result]))
            } catch {
                return .object(TlObject("mt_rpc_result", [
                    "req_msg_id": .long(reqMsgId),
                    "result": .object(TlObject("mt_rpc_error", [
                        "error_code": .int(500),
                        "error_message": .string("TL_DECODE_ERROR: \(error.localizedDescription)"),
                    ])),
                ]))
            }
        case Self.vectorId:
            let count = Int(try readInt(from: d, offset: &offset))
            var items: [TlValue] = []
            for _ in 0..<max(0, count) {
                items.append(try readObject(from: d, offset: &offset, expectedCtorId: nil))
            }
            return .vector(items)
        default:
            break
        }

        guard let def = byId[id] else {
            throw TlSchemaError.unknownConstructorId(id)
        }
        var fields: [String: TlValue] = [:]
        var flags: [String: Int32] = [:]
        for arg in def.args {
            if arg.type == "#" {
                let f = try readInt(from: d, offset: &offset)
                flags[arg.name] = f
                fields[arg.name] = .int(f)
                continue
            }
            if let ff = arg.flagField {
                let active = ((flags[ff] ?? 0) & Int32(1 << arg.flagBit)) != 0
                if !active {
                    if arg.type == "true" { fields[arg.name] = .bool(false) }
                    continue
                }
                if arg.type == "true" {
                    fields[arg.name] = .bool(true)
                    continue
                }
            }
            if arg.isVector {
                if !arg.isBareVector {
                    let vid = try readInt(from: d, offset: &offset)
                    if vid != Self.vectorId {
                        throw TlSchemaError.expectedVector
                    }
                }
                let count = Int(try readInt(from: d, offset: &offset))
                let maxReasonable = max(0, (d.count - offset) / 4)
                var items: [TlValue] = []
                items.reserveCapacity(min(max(0, count), maxReasonable))
                for _ in 0..<max(0, count) {
                    items.append(try readValue(type: arg.type, bare: arg.isBareType, bareCtorId: arg.bareCtorId, from: d, offset: &offset))
                }
                fields[arg.name] = .vector(items)
            } else {
                fields[arg.name] = try readValue(type: arg.type, bare: arg.isBareType, bareCtorId: arg.bareCtorId, from: d, offset: &offset)
            }
        }
        return .object(TlObject(def.name, fields))
    }

    private func readValue(type: String, bare: Bool, bareCtorId: Int32, from d: Data, offset: inout Int) throws -> TlValue {
        switch type {
        case "int": return .int(try readInt(from: d, offset: &offset))
        case "long", "int53": return .long(try readLong(from: d, offset: &offset))
        case "double": return .double(try readDouble(from: d, offset: &offset))
        case "int128": return .bytes(try readRaw(from: d, offset: &offset, count: 16))
        case "int256": return .bytes(try readRaw(from: d, offset: &offset, count: 32))
        case "bytes": return .bytes(try readBytes(from: d, offset: &offset))
        case "string": return .string(String(decoding: try readBytes(from: d, offset: &offset), as: UTF8.self))
        case "Bool": return .bool(try readInt(from: d, offset: &offset) == Self.boolTrueId)
        case "true": return .bool(true)
        default:
            return try readObject(from: d, offset: &offset, expectedCtorId: (bare && bareCtorId != 0) ? bareCtorId : nil)
        }
    }
}

// MARK: - 4. Stripped JPEG Reconstruction & Live TL -> Export JSON Mapper

public enum StrippedPhoto {
    private static let header: [UInt8] = {
        let hex =
            "ffd8ffe000104a46494600010100000100010000ffdb004300281c1e231e19282321232d2b28303c64413c37373c7b585d4964918099968f808c8aa0b4e6c3a0aadaad8a8cc8ffcbdaeef5ffffff9bc1fffffffaffe6fdfff8ffdb0043012b2d2d3c353c76414176f8a58ca5f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8ffc00011080000000003012200021101031101ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffc4001f0100030101010101010101010000000000000102030405060708090a0bffc400b51100020102040403040705040400010277000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9faffda000c03010002110311003f00"
        var out: [UInt8] = []
        out.reserveCapacity(hex.count / 2)
        var i = hex.startIndex
        while i < hex.endIndex {
            let next = hex.index(i, offsetBy: 2)
            out.append(UInt8(hex[i..<next], radix: 16) ?? 0)
            i = next
        }
        return out
    }()

    /// Rebuilds Telegram's `photoStrippedSize` (type `0x01`, height, width, scan data) by patching SOF0 offsets 164/166 and appending EOI.
    public static func toJPEG(_ stripped: Data) -> Data? {
        guard stripped.count >= 3, stripped[stripped.startIndex] == 1 else { return nil }
        var out = Data(header)
        out[164] = stripped[stripped.startIndex + 1]
        out[166] = stripped[stripped.startIndex + 2]
        out.append(stripped.dropFirst(3))
        out.append(contentsOf: [0xFF, 0xD9])
        return out
    }

    public static func dataURL(from thumbs: [TlObject]) -> String? {
        guard let bytes = thumbs.first(where: { $0.name == "photoStrippedSize" })?.bytes("bytes"),
              let jpg = toJPEG(bytes) else { return nil }
        return "data:image/jpeg;base64,\(jpg.base64EncodedString())"
    }
}

public struct LiveMediaRef: Sendable, Hashable {
    public var path: String
    public var dcId: Int
    public var location: TlObject
    public var size: Int?

    public init(path: String, dcId: Int, location: TlObject, size: Int? = nil) {
        self.path = path
        self.dcId = dcId
        self.location = location
        self.size = size
    }
}

public enum TelegramLiveMapper {
    public static let mostLiveFileBytes: Int64 = 100 * 1024 * 1024
    private static let tooBig = "(File over 100 MB, in Telegram.)"

    public struct PeerNames: Sendable {
        public var users: [Int64: String]
        public var chats: [Int64: String]

        public init(users: [Int64: String] = [:], chats: [Int64: String] = [:]) {
            self.users = users
            self.chats = chats
        }

        public func peerName(_ peer: TlObject?) -> String {
            switch peer?.name {
            case "peerUser": return users[peer?.long("user_id") ?? 0] ?? "Deleted Account"
            case "peerChat": return chats[peer?.long("chat_id") ?? 0] ?? "Group"
            case "peerChannel": return chats[peer?.long("channel_id") ?? 0] ?? "Channel"
            default: return "Deleted Account"
            }
        }

        public static func peerIdString(_ peer: TlObject?) -> String? {
            switch peer?.name {
            case "peerUser": return peer?.long("user_id").map { "user\($0)" }
            case "peerChat": return peer?.long("chat_id").map { "chat\($0)" }
            case "peerChannel": return peer?.long("channel_id").map { "channel\($0)" }
            default: return nil
            }
        }
    }

    public static func exportChatType(
        peerType: TelegramPeerType, peerId: Int64, selfId: Int64,
        isBot: Bool = false, isMegagroup: Bool = false, isBroadcast: Bool = false, hasUsername: Bool = false
    ) -> String {
        switch peerType {
        case .user:
            if peerId == selfId { return "saved_messages" }
            return isBot ? "bot_chat" : "personal_chat"
        case .chat:
            return "private_group"
        case .channel:
            if isBroadcast { return hasUsername ? "public_channel" : "private_channel" }
            if isMegagroup { return hasUsername ? "public_supergroup" : "private_supergroup" }
            return hasUsername ? "public_channel" : "private_channel"
        }
    }

    public static func exportEntities(text: String, entities: [TlObject]) -> [JSONValue] {
        let u16 = Array(text.utf16)
        let total = u16.count
        func sub(_ a: Int, _ b: Int) -> String {
            let lo = max(0, min(total, a))
            let hi = max(lo, min(total, b))
            return String(decoding: u16[lo..<hi], as: UTF16.self)
        }

        let sorted = entities.sorted { ($0.int("offset") ?? 0) < ($1.int("offset") ?? 0) }
        var blockEnts: [TlObject] = []
        for e in sorted where e.name == "messageEntityPre" || e.name == "messageEntityBlockquote" {
            let off = Int(e.int("offset") ?? 0)
            if let last = blockEnts.last {
                let prevEnd = Int(last.int("offset") ?? 0) + Int(last.int("length") ?? 0)
                if off < prevEnd { continue }
            }
            blockEnts.append(e)
        }

        struct InlineSpan {
            let start: Int
            let end: Int
            let kind: String
            let href: String?
        }

        let inlineSpans: [InlineSpan] = sorted.compactMap { e in
            let off = max(0, min(total, Int(e.int("offset") ?? 0)))
            let end = max(off, min(total, off + Int(e.int("length") ?? 0)))
            let whole = sub(off, end)
            switch e.name {
            case "messageEntityBold": return InlineSpan(start: off, end: end, kind: "bold", href: nil)
            case "messageEntityItalic": return InlineSpan(start: off, end: end, kind: "italic", href: nil)
            case "messageEntityUnderline": return InlineSpan(start: off, end: end, kind: "underline", href: nil)
            case "messageEntityStrike": return InlineSpan(start: off, end: end, kind: "strikethrough", href: nil)
            case "messageEntityCode": return InlineSpan(start: off, end: end, kind: "code", href: nil)
            case "messageEntitySpoiler": return InlineSpan(start: off, end: end, kind: "spoiler", href: nil)
            case "messageEntityUrl":
                let hasScheme = whole.firstMatch(of: /^[a-zA-Z][a-zA-Z0-9+.-]*:/) != nil
                return InlineSpan(start: off, end: end, kind: "text_link", href: hasScheme ? whole : "https://\(whole)")
            case "messageEntityTextUrl": return InlineSpan(start: off, end: end, kind: "text_link", href: e.str("url") ?? "")
            case "messageEntityEmail": return InlineSpan(start: off, end: end, kind: "text_link", href: "mailto:\(whole)")
            default: return nil
            }
        }

        var parts: [JSONValue] = []
        func emitWords(_ from: Int, _ to: Int) {
            guard to > from else { return }
            var cuts = Set<Int>([from, to])
            for sp in inlineSpans {
                if sp.start > from && sp.start < to { cuts.insert(sp.start) }
                if sp.end > from && sp.end < to { cuts.insert(sp.end) }
            }
            let pts = cuts.sorted()
            for i in 0..<(pts.count - 1) {
                let a = pts[i], b = pts[i + 1]
                let piece = sub(a, b)
                let matching = inlineSpans.filter { $0.start <= a && $0.end >= b }
                if matching.isEmpty {
                    parts.append(["type": "plain", "text": .string(piece)])
                } else {
                    var obj: [String: JSONValue] = ["type": .string(matching[0].kind), "text": .string(piece)]
                    if matching.count > 1 {
                        obj["types"] = .array(matching.map { .string($0.kind) })
                    }
                    if let href = matching.compactMap(\.href).first {
                        obj["href"] = .string(href)
                    }
                    parts.append(.object(obj))
                }
            }
        }

        var cursor = 0
        for b in blockEnts {
            let off = max(cursor, min(total, Int(b.int("offset") ?? 0)))
            let end = max(off, min(total, off + Int(b.int("length") ?? 0)))
            emitWords(cursor, off)
            let inside = sub(off, end)
            if b.name == "messageEntityPre" {
                var o: [String: JSONValue] = ["type": "pre", "text": .string(inside)]
                if let lang = b.str("language"), !lang.isEmpty { o["language"] = .string(lang) }
                parts.append(.object(o))
            } else {
                parts.append(["type": "blockquote", "text": .string(inside)])
            }
            cursor = end
        }
        emitWords(cursor, total)
        return parts
    }

    public struct ParsedReaction: Sendable, Hashable {
        public var emoji: String
        public var count: Int
        public var chosen: Bool
        public var recentPeers: [TlObject]

        public init(emoji: String, count: Int, chosen: Bool, recentPeers: [TlObject]) {
            self.emoji = emoji
            self.count = count
            self.chosen = chosen
            self.recentPeers = recentPeers
        }
    }

    public static func reactionEmoji(_ reaction: TlObject?) -> String? {
        switch reaction?.name {
        case "reactionEmoji": return reaction?.str("emoticon")
        case "reactionPaid": return "⭐"
        default: return nil
        }
    }

    public static func parseReactions(_ reactionsObj: TlObject) -> [ParsedReaction] {
        var recentByEmoji: [String: [TlObject]] = [:]
        for rec in reactionsObj.objects("recent_reactions") {
            guard let emoji = reactionEmoji(rec.obj("reaction")), let peer = rec.obj("peer_id") else { continue }
            recentByEmoji[emoji, default: []].append(peer)
        }
        var out: [ParsedReaction] = []
        for r in reactionsObj.objects("results") {
            guard let emoji = reactionEmoji(r.obj("reaction")) else { continue }
            let count = Int(r.int("count") ?? 1)
            let chosen = r.bool("chosen_order") || r.int("chosen_order") != nil
            out.append(ParsedReaction(
                emoji: emoji,
                count: count,
                chosen: chosen,
                recentPeers: recentByEmoji[emoji] ?? []
            ))
        }
        return out
    }

    public static func mapCardReactions(
        _ reactionsObj: TlObject,
        selfId: Int64?,
        accountId: String
    ) -> [String: [String]] {
        var next: [String: [String]] = [:]
        for entry in parseReactions(reactionsObj) {
            var by: [String] = []
            for p in entry.recentPeers {
                if let selfId, p.name == "peerUser", p.long("user_id") == selfId {
                    if !by.contains(accountId) { by.append(accountId) }
                } else if let pidStr = PeerNames.peerIdString(p) {
                    let key = "telegram:\(pidStr)"
                    if !by.contains(key) { by.append(key) }
                }
            }
            if entry.chosen, !by.contains(accountId) {
                by.insert(accountId, at: 0)
            }
            while by.count < entry.count {
                by.append("telegram:someone-\(by.count)")
            }
            next[entry.emoji] = by
        }
        return next
    }

    public static func exportReactions(
        _ reactionsObj: TlObject,
        names: PeerNames,
        selfId: Int64?
    ) -> [JSONValue] {
        var mapped: [JSONValue] = []
        for entry in parseReactions(reactionsObj) {
            var matchingRecent: [JSONValue] = entry.recentPeers.compactMap { p in
                guard let pid = PeerNames.peerIdString(p) else { return nil }
                return ["from_id": .string(pid), "from": .string(names.peerName(p))]
            }
            if entry.chosen, let selfId {
                let myPid = "user\(selfId)"
                if !matchingRecent.contains(where: { $0["from_id"]?.stringValue == myPid }) {
                    matchingRecent.insert(["from_id": .string(myPid), "from": .string(names.users[selfId] ?? "You")], at: 0)
                }
            }
            mapped.append([
                "emoji": .string(entry.emoji),
                "count": .int(Int64(entry.count)),
                "recent": .array(matchingRecent),
            ])
        }
        return mapped
    }

    public static func mapMessage(
        _ msg: TlObject,
        chatId: String,
        peerType: TelegramPeerType,
        peerId: Int64,
        names: PeerNames,
        selfId: Int64? = nil
    ) -> (raw: [String: JSONValue], mediaRef: LiveMediaRef?)? {
        guard let id = msg.int("id").map(Int64.init), let date = msg.int("date").map(Int64.init) else { return nil }
        let fromPeer = resolveFromPeer(msg, peerType: peerType, peerId: peerId, selfId: selfId)
        let fromId = PeerNames.peerIdString(fromPeer)
        let fromName = names.peerName(fromPeer)

        if msg.name == "messageService" {
            guard let raw = mapServiceMessage(
                msg, id: id, date: date, fromId: fromId, fromName: fromName, names: names
            ) else { return nil }
            return (raw, nil)
        }

        guard msg.name == "message" else { return nil }
        var out: [String: JSONValue] = [
            "id": .int(id), "type": "message", "date_unixtime": .int(date),
            "from": .string(fromName),
        ]
        if let fromId { out["from_id"] = .string(fromId) }

        applyTextAndMetadata(from: msg, names: names, selfId: selfId, into: &out)
        var mediaRef: LiveMediaRef? = nil
        if let media = msg.obj("media") {
            mediaRef = mapMedia(media, chatId: chatId, msgId: id, into: &out)
        }
        return (out, mediaRef)
    }

    private static func resolveFromPeer(
        _ msg: TlObject,
        peerType: TelegramPeerType,
        peerId: Int64,
        selfId: Int64?
    ) -> TlObject? {
        if let explicit = msg.obj("from_id") { return explicit }
        if msg.bool("out"), let selfId { return TlObject("peerUser", ["user_id": .long(selfId)]) }
        if peerType == .user { return TlObject("peerUser", ["user_id": .long(peerId)]) }
        if peerType == .channel { return TlObject("peerChannel", ["channel_id": .long(peerId)]) }
        return nil
    }

    private static func mapServiceMessage(
        _ msg: TlObject,
        id: Int64,
        date: Int64,
        fromId: String?,
        fromName: String,
        names: PeerNames
    ) -> [String: JSONValue]? {
        let action = msg.obj("action")
        var out: [String: JSONValue] = [
            "id": .int(id), "type": "service", "date_unixtime": .int(date),
            "actor": .string(fromName),
        ]
        if let fromId { out["actor_id"] = .string(fromId) }
        switch action?.name {
        case "messageActionChatCreate":
            out["action"] = "create_group"
            if let t = action?.str("title") { out["title"] = .string(t) }
        case "messageActionChatEditTitle":
            out["action"] = "edit_group_title"
            if let t = action?.str("title") { out["title"] = .string(t) }
        case "messageActionChatEditPhoto": out["action"] = "edit_group_photo"
        case "messageActionChatDeletePhoto": out["action"] = "delete_group_photo"
        case "messageActionChatAddUser":
            out["action"] = "invite_members"
            let uids = action?.list("users").compactMap(\.longValue) ?? []
            out["members"] = .array(uids.map { .string(names.users[$0] ?? "Deleted Account") })
        case "messageActionChatDeleteUser":
            out["action"] = "remove_members"
            let uid = action?.long("user_id") ?? 0
            out["members"] = .array([.string(names.users[uid] ?? "Deleted Account")])
        case "messageActionChatJoinedByLink": out["action"] = "join_group_by_link"
        case "messageActionPinMessage":
            out["action"] = "pin_message"
            if let rid = msg.obj("reply_to")?.int("reply_to_msg_id").map(Int64.init) {
                out["message_id"] = .int(rid)
            }
        case "messageActionContactSignUp": out["action"] = "joined_telegram"
        case "messageActionPhoneCall":
            out["action"] = "phone_call"
            if let dur = action?.int("duration") { out["duration_seconds"] = .int(Int64(dur)) }
            let reason = action?.obj("reason")?.name
            if reason == "phoneCallDiscardReasonMissed" { out["discard_reason"] = "missed" }
            else if reason == "phoneCallDiscardReasonBusy" { out["discard_reason"] = "busy" }
        default:
            return nil
        }
        return out
    }

    private static func applyTextAndMetadata(
        from msg: TlObject,
        names: PeerNames,
        selfId: Int64?,
        into out: inout [String: JSONValue]
    ) {
        let text = msg.str("message") ?? ""
        let ents = msg.objects("entities")
        if !text.isEmpty {
            out["text"] = .string(text)
            if !ents.isEmpty {
                out["text_entities"] = .array(exportEntities(text: text, entities: ents))
            }
        }
        if let editDate = msg.int("edit_date"), editDate > 0 {
            out["edited_unixtime"] = .int(Int64(editDate))
        }
        if let replyTo = msg.obj("reply_to"), let rid = replyTo.int("reply_to_msg_id"), replyTo.obj("reply_to_peer_id") == nil {
            out["reply_to_message_id"] = .int(Int64(rid))
        }
        if let fwd = msg.obj("fwd_from") {
            let fwdName = fwd.str("from_name") ?? fwd.obj("from_id").map { names.peerName($0) }
            if let fwdName, !fwdName.isEmpty { out["forwarded_from"] = .string(fwdName) }
        }
        if let reactionsObj = msg.obj("reactions") {
            let mapped = exportReactions(reactionsObj, names: names, selfId: selfId)
            if !mapped.isEmpty { out["reactions"] = .array(mapped) }
        }
    }

    private static func mapMedia(
        _ media: TlObject,
        chatId: String,
        msgId: Int64,
        into out: inout [String: JSONValue]
    ) -> LiveMediaRef? {
        switch media.name {
        case "messageMediaPhoto":
            return mapPhotoMedia(media, chatId: chatId, msgId: msgId, into: &out)
        case "messageMediaDocument":
            return mapDocumentMedia(media, chatId: chatId, msgId: msgId, into: &out)
        case "messageMediaGeo", "messageMediaVenue", "messageMediaGeoLive":
            if let geo = media.obj("geo"), let lat = geo.double("lat"), let lng = geo.double("long") {
                out["location_information"] = ["latitude": .double(lat), "longitude": .double(lng)]
                if let title = media.str("title") { out["place_name"] = .string(title) }
                if let addr = media.str("address") { out["address"] = .string(addr) }
            }
            return nil
        case "messageMediaContact":
            var contact: [String: JSONValue] = [:]
            if let fn = media.str("first_name") { contact["first_name"] = .string(fn) }
            if let ln = media.str("last_name") { contact["last_name"] = .string(ln) }
            if let ph = media.str("phone_number") { contact["phone_number"] = .string(ph) }
            out["contact_information"] = .object(contact)
            return nil
        default:
            return nil
        }
    }

    private static func mapPhotoMedia(
        _ media: TlObject,
        chatId: String,
        msgId: Int64,
        into out: inout [String: JSONValue]
    ) -> LiveMediaRef? {
        guard let photo = media.obj("photo"), photo.name == "photo",
              let pid = photo.long("id"), let hash = photo.long("access_hash"),
              let fileRef = photo.bytes("file_reference"), let dc = photo.int("dc_id") else {
            return nil
        }
        let sizes = photo.objects("sizes")
        let best = sizes
            .filter { $0.name == "photoSize" || $0.name == "photoSizeProgressive" }
            .max { Int($0.int("w") ?? 0) * Int($0.int("h") ?? 0) < Int($1.int("w") ?? 0) * Int($1.int("h") ?? 0) }
        let path = "tg/\(chatId)/\(msgId)/photo.jpg"
        out["photo"] = .string(path)
        if let w = best?.int("w"), let h = best?.int("h"), w > 0, h > 0 {
            out["width"] = .int(Int64(w))
            out["height"] = .int(Int64(h))
        }
        if let thumb = StrippedPhoto.dataURL(from: sizes) {
            out["thumb_data"] = .string(thumb)
        }
        let loc = TlObject("inputPhotoFileLocation", [
            "id": .long(pid), "access_hash": .long(hash),
            "file_reference": .bytes(fileRef), "thumb_size": .string(best?.str("type") ?? "x"),
        ])
        let photoSize: Int? = best?.int("size").map(Int.init)
            ?? best?.list("sizes").compactMap(\.intValue).last.map(Int.init)
        return LiveMediaRef(path: path, dcId: Int(dc), location: loc, size: photoSize)
    }

    private static func mapDocumentMedia(
        _ media: TlObject,
        chatId: String,
        msgId: Int64,
        into out: inout [String: JSONValue]
    ) -> LiveMediaRef? {
        guard let doc = media.obj("document"), doc.name == "document",
              let did = doc.long("id"), let hash = doc.long("access_hash"),
              let fileRef = doc.bytes("file_reference"), let dc = doc.int("dc_id") else {
            return nil
        }
        let size = doc.long("size") ?? 0
        let mime = doc.str("mime_type") ?? "application/octet-stream"
        let attrs = doc.objects("attributes")
        let fileName = attrs.first(where: { $0.name == "documentAttributeFilename" })?.str("file_name")
        let stickerAttr = attrs.first { $0.name == "documentAttributeSticker" }
        let isAnim = attrs.contains { $0.name == "documentAttributeAnimated" }
        let videoAttr = attrs.first { $0.name == "documentAttributeVideo" }
        let audioAttr = attrs.first { $0.name == "documentAttributeAudio" }
        let imgSize = attrs.first { $0.name == "documentAttributeImageSize" }

        let mediaType = documentMediaType(
            isSticker: stickerAttr != nil,
            isRound: videoAttr?.bool("round_message") == true,
            isAnimated: isAnim,
            isVoice: audioAttr?.bool("voice") == true,
            hasAudio: audioAttr != nil,
            hasVideo: videoAttr != nil,
            mime: mime
        )
        let name = fileName ?? "file.\(defaultExtension(forMime: mime))"
        out["media_type"] = .string(mediaType)
        out["mime_type"] = .string(mime)
        out["file_name"] = .string(name)
        if let stickerEmoji = stickerAttr?.str("alt"), !stickerEmoji.isEmpty {
            out["sticker_emoji"] = .string(stickerEmoji)
        }
        if let dur = videoAttr?.double("duration") ?? audioAttr?.double("duration"), dur > 0 {
            out["duration_seconds"] = .double(dur)
        }
        if let w = videoAttr?.int("w") ?? imgSize?.int("w"), let h = videoAttr?.int("h") ?? imgSize?.int("h"), w > 0, h > 0 {
            out["width"] = .int(Int64(w))
            out["height"] = .int(Int64(h))
        }
        if let thumb = StrippedPhoto.dataURL(from: doc.objects("thumbs")) {
            out["thumb_data"] = .string(thumb)
        }
        guard size <= mostLiveFileBytes else {
            out["file"] = .string(tooBig)
            return nil
        }
        let path = "tg/\(chatId)/\(msgId)/\(name)"
        out["file"] = .string(path)
        let loc = TlObject("inputDocumentFileLocation", [
            "id": .long(did), "access_hash": .long(hash),
            "file_reference": .bytes(fileRef), "thumb_size": .string(""),
        ])
        return LiveMediaRef(path: path, dcId: Int(dc), location: loc, size: size > 0 ? Int(size) : nil)
    }

    private static func documentMediaType(
        isSticker: Bool,
        isRound: Bool,
        isAnimated: Bool,
        isVoice: Bool,
        hasAudio: Bool,
        hasVideo: Bool,
        mime: String
    ) -> String {
        if isSticker { return "sticker" }
        if isRound { return "video_message" }
        if isAnimated { return "animation" }
        if isVoice { return "voice_message" }
        if hasAudio { return "audio_file" }
        if hasVideo || mime.hasPrefix("video/") { return "video_file" }
        return "file"
    }

    private static func defaultExtension(forMime mime: String) -> String {
        switch mime {
        case "image/jpeg": return "jpg"
        case "image/png": return "png"
        case "image/webp": return "webp"
        case "video/mp4": return "mp4"
        case "audio/ogg": return "ogg"
        case "audio/mpeg": return "mp3"
        case "application/x-tgsticker": return "tgs"
        default: return "bin"
        }
    }
}
