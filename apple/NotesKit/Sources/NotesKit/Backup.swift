import Foundation

/// Backups and Markdown export, as the web app's `backup.ts`: the same JSON a backup from the web holds, so either
/// restores the other's, and the same Markdown files with front matter, zipped.
public enum Backup {
    public static let format = "notes-app-backup"

    struct BackupError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// A card as the web app's backup writes it: its envelope and payload as one object.
    static func json(_ card: Card) -> JSONValue {
        var o = card.payload
        o["id"] = .string(card.id)
        o["vaultId"] = .string(card.vaultId)
        o["updatedAt"] = .int(card.updatedAt)
        o["deleted"] = .bool(card.deleted)
        o["seq"] = .int(card.seq)
        if o["createdAt"] == nil { o["createdAt"] = .int(card.createdAt) }
        return .object(o)
    }

    static func iso(_ ms: Int64) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: Date(ms: ms))
    }

    /// A backup of these vaults and cards, as JSON text.
    public static func make(vaults: [Vault], cards: [Card], now: Int64 = Repository.milliseconds()) throws -> Data {
        let vaultJSON = try vaults.map { try JSON.decode(JSONValue.self, from: JSON.string($0)) }
        let backup: JSONValue = [
            "format": .string(format), "version": 1, "exportedAt": .string(iso(now)), "vaults": .array(vaultJSON),
            "cards": .array(cards.map(json)),
        ]
        return try JSON.encoder.encode(backup)
    }

    static func isTime(_ v: JSONValue?) -> Bool { timeValue(v) != nil }
    static func timeValue(_ v: JSONValue?) -> Int64? {
        if let i = v?.intValue { return i }
        if case .double(let d) = v, d.isFinite, d >= Double(Int64.min), d < Double(Int64.max) {
            return Int64(d)
        }
        return nil
    }
    static func strings(_ v: JSONValue?) -> Bool { v?.arrayValue?.allSatisfy { $0.stringValue != nil } ?? false }

    /// Everything the app reads from a card is there and of the right kind, so a hand-edited backup can't bring in a
    /// card that breaks it.
    static func isCard(_ c: [String: JSONValue]) -> Bool {
        guard let id = c["id"]?.stringValue, !id.isEmpty, c["vaultId"]?.stringValue != nil, isTime(c["updatedAt"]), isTime(c["createdAt"]),
            c["title"]?.stringValue != nil, c["content"]?["type"] == "doc", strings(c["tags"]),
            let type = c["type"]?.stringValue.flatMap(CardType.init(rawValue:))
        else { return false }
        if let d = c["deleted"], d.boolValue == nil { return false }
        if let color = c["color"], !color.isNull, color.stringValue == nil { return false }
        switch type {
        case .todo:
            let status = c["status"]?.stringValue
            let dueOk = c["due"] == nil || c["due"]?.isNull == true || DateKey.isKey(c["due"]?.stringValue)
            return (status == "open" || status == "done") && dueOk
        case .tag:
            return c["pinned"]?.boolValue != nil
        case .note:
            return true
        }
    }

    /// The cards of a backup, checked; throws a sentence saying what's wrong.
    public static func parse(_ data: Data) throws -> [Card] {
        guard let root = try? JSONDecoder().decode(JSONValue.self, from: data), root.objectValue != nil else { throw BackupError(message: "That file is not valid JSON.") }
        guard root["format"]?.stringValue == format else { throw BackupError(message: "That file is not a backup from this app.") }
        guard root["version"]?.intValue == 1 else { throw BackupError(message: "This backup uses a version this app can't read.") }
        guard let list = root["cards"]?.arrayValue, root["vaults"]?.arrayValue != nil else { throw BackupError(message: "That backup is damaged: some cards are missing required fields.") }
        return try list.map { value in
            guard let raw = value.objectValue else { throw BackupError(message: "That backup is damaged: some cards are missing required fields.") }
            let o = modernPayload(raw)
            guard isCard(o) else { throw BackupError(message: "That backup is damaged: some cards are missing required fields.") }
            var payload = o
            for key in ["id", "vaultId", "updatedAt", "deleted", "seq"] { payload.removeValue(forKey: key) }
            if let created = timeValue(o["createdAt"]) { payload["createdAt"] = .int(created) }
            return Card(
                id: o["id"]!.stringValue!, vaultId: o["vaultId"]!.stringValue!, updatedAt: timeValue(o["updatedAt"]) ?? 0, deleted: o["deleted"]?.boolValue ?? false,
                seq: 0, payload: payload)
        }
    }

    // MARK: Markdown

    public struct File: Sendable, Hashable {
        public var path: String
        public var text: String
    }

    static func safeName(_ title: String) -> String {
        var name = title.replacing(/[\/\\:*?"<>|\x00-\x1f]/, with: " ").replacing(/\s+/, with: " ").trimmingCharacters(in: .whitespaces)
        while name.hasPrefix(".") { name.removeFirst() }
        let short = String(name.prefix(80)).trimmingCharacters(in: .whitespaces)
        return short.isEmpty ? "Untitled" : short
    }

    static func yaml(_ s: String) -> String { (try? JSON.string(s)) ?? "\"\"" }

    /// Every live card as a Markdown file with front matter: id, type, title, a todo's status and dates, tags, and
    /// when it was made and changed; its pages follow under headings of their own, and a stack lists its entries.
    /// Always excludes sealed and view-once entries; when `vaults` is provided, also restricts to allowed vaults and drops expired disappearing entries.
    public static func markdownFiles(
        _ index: CardIndex,
        vaults: [String: Vault]? = nil,
        now: Int64 = Repository.milliseconds()
    ) -> [File] {
        var used = Set<String>()
        let folder: [CardType: String] = [.note: "notes", .todo: "todos", .tag: "tags"]
        let exportable = index.live.filter { card in
            if card.sealed || card.viewOnce { return false }
            if let vaults {
                guard let vault = vaults[card.vaultId] else { return false }
                if card.isExpired(chat: vault.chat, now: now) { return false }
            }
            return true
        }
        return exportable.map { card in
            let base = safeName(card.title)
            var path = "\(folder[card.type]!)/\(base).md"
            var n = 2
            while used.contains(path.lowercased()) {
                path = "\(folder[card.type]!)/\(base) (\(n)).md"
                n += 1
            }
            used.insert(path.lowercased())
            var front = ["id: \(card.id)", "type: \(card.type.rawValue)", "title: \(yaml(card.title))"]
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
            if !tags.isEmpty { front.append("tags: [\(tags.map { yaml($0.title) }.joined(separator: ", "))]") }
            front.append("created: \(iso(card.createdAt))")
            front.append("updated: \(iso(card.updatedAt))")
            let pages = card.turnPages.enumerated().map { "\n\n## Page \($0.offset + 2)\n\n" + Markdown.from($0.element, title: index.titleOf) }.joined()
            let entries = card.isStack ? index.stackEntries(card) : []
            let stacked = entries.isEmpty ? "" : "\n\n## In this stack\n\n" + entries.enumerated().map { "\($0.offset + 1). [[\(index.linkTitle($0.element.id, fallback: $0.element.displayTitle))]]" }.joined(separator: "\n")
            let body = Markdown.from(card.content, title: index.titleOf) + pages + stacked
            return File(path: path, text: "---\n\(front.joined(separator: "\n"))\n---\n\n# \(card.title)\n\n\(body)\n")
        }
    }

    // MARK: Zip

    static let crcTable: [UInt32] = (0..<256).map { i in
        var c = UInt32(i)
        for _ in 0..<8 { c = c & 1 != 0 ? 0xEDB8_8320 ^ (c >> 1) : c >> 1 }
        return c
    }

    static func crc32(_ data: Data) -> UInt32 {
        var c: UInt32 = 0xFFFF_FFFF
        for b in data { c = crcTable[Int((c ^ UInt32(b)) & 0xFF)] ^ (c >> 8) }
        return c ^ 0xFFFF_FFFF
    }

    /// Files in a zip, stored as they are (no compression), names in UTF-8.
    public static func zip(_ files: [File]) -> Data {
        RichExport.zipData(files.map { ($0.path, Data($0.text.utf8)) })
    }
}

extension Repository {
    public struct ImportResult: Sendable { public var added = 0, updated = 0, skipped = 0 }

    /// Merges a backup atomically, keeping whichever version of each card is newest. Cards from unknown or unwritable
    /// vaults move into an unlocked writable vault. Existing cards in locked, sealed, withheld, or read-only vaults are
    /// never overwritten or moved.
    public func importBackup(_ cards: [Card], locked: Set<String> = []) throws -> ImportResult {
        let allVaults = try vaults()
        let writableIds = Set(allVaults.filter { !$0.isWithheld && $0.canPost }.map(\.id))
        func isVaultUnlockedWritable(_ id: String) -> Bool {
            writableIds.contains(id) && !locked.contains(id) && (!keyring.isEncrypted(id) || keyring.hasKey(id))
        }
        let defaultId = try? defaultVaultId()
        let target: String? = (defaultId.flatMap { isVaultUnlockedWritable($0) ? $0 : nil })
            ?? allVaults.first(where: { isVaultUnlockedWritable($0.id) })?.id

        var result = ImportResult()
        // Track pending batch updates by id so duplicate ids inside the backup resolve deterministically.
        var pendingById: [String: (index: Int, updatedAt: Int64, wasUpdate: Bool)] = [:]
        var toWrite: [Card] = []

        for var card in cards {
            if !writableIds.contains(card.vaultId) {
                guard let target else {
                    result.skipped += 1
                    continue
                }
                card.vaultId = target
            }
            if !isVaultUnlockedWritable(card.vaultId) {
                result.skipped += 1
                continue
            }
            if let existingBatch = pendingById[card.id] {
                if existingBatch.updatedAt >= card.updatedAt {
                    result.skipped += 1
                    continue
                }
                card.seq = toWrite[existingBatch.index].seq
                toWrite[existingBatch.index] = card
                pendingById[card.id] = (existingBatch.index, card.updatedAt, existingBatch.wasUpdate)
                result.skipped += 1
                continue
            }
            if let current = try self.card(card.id) {
                // Never overwrite or move an existing card belonging to a sealed, locked, withheld, or read-only vault.
                if current.sealed || !isVaultUnlockedWritable(current.vaultId) || current.updatedAt >= card.updatedAt {
                    result.skipped += 1
                    continue
                }
                card.seq = current.seq
                pendingById[card.id] = (toWrite.count, card.updatedAt, true)
                toWrite.append(card)
                result.updated += 1
            } else {
                pendingById[card.id] = (toWrite.count, card.updatedAt, false)
                toWrite.append(card)
                result.added += 1
            }
        }
        if !toWrite.isEmpty {
            try putImportedBatch(toWrite)
        }
        return result
    }
}
