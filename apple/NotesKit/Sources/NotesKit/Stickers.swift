import Foundation

/// Per-account favorite stickers, custom sticker collections, custom search labels,
/// recent stickers, Telegram sticker visibility scope, and `:shortcode` emoji query matching
/// (port of `src/domain/stickers.ts` and `src/state/stickerSync.ts`).
public enum Stickers {
    public static let draftsKind = "stickers"
    public static let favoritesKey = "favorites"
    public static let collectionsKey = "collections"
    public static let labelsKey = "labels"
    public static let tgEverywhereKey = "tgEverywhere"

    public static let maxFavorites = 120
    public static let maxCollections = 30
    public static let maxCollectionStickers = 120
    public static let maxLabelLength = 80
    public static let maxCollectionName = 40

    public struct FavoriteSticker: Codable, Sendable, Hashable, Identifiable {
        /// Primary attachment ID for local stickers, or Telegram doc/file ID when `tgPackId` is set.
        public var id: String
        /// Canonical sticker identity shared across sent copies (`tg:<id>` or original sticker ID) for deduplication.
        public var sourceId: String?
        /// Companion `.tgs` Lottie animation attachment ID for animated stickers.
        public var motionId: String?
        /// True for WebM video stickers.
        public var isVideo: Bool?
        /// Still poster attachment ID for video stickers, when available.
        public var poster: String?
        /// Associated emoji (for search and Telegram `alt`).
        public var emoji: String?
        /// Telegram pack ID when saved from a Telegram pack.
        public var tgPackId: String?
        /// True when a Telegram-sourced favorite/collection item has been backed up to Google Drive so devices without Telegram can display and send it.
        public var driveBacked: Bool?
        /// When this sticker was saved (or sent, for recents), epoch ms.
        public var addedAt: Int64

        public init(
            id: String,
            sourceId: String? = nil,
            motionId: String? = nil,
            isVideo: Bool? = nil,
            poster: String? = nil,
            emoji: String? = nil,
            tgPackId: String? = nil,
            driveBacked: Bool? = nil,
            addedAt: Int64 = 0
        ) {
            self.id = id
            self.sourceId = sourceId
            self.motionId = motionId
            self.isVideo = isVideo
            self.poster = poster
            self.emoji = emoji
            self.tgPackId = tgPackId
            self.driveBacked = driveBacked
            self.addedAt = addedAt
        }

        public var isTelegram: Bool {
            tgPackId?.isEmpty == false
        }

        /// True when `id` is a Google Drive attachment ID playable even on devices not linked to Telegram.
        public var isDriveBacked: Bool {
            driveBacked == true || !isTelegram
        }

        public var labelKey: String {
            sourceId ?? id
        }

        public var json: JSONValue {
            var obj: [String: JSONValue] = [
                "id": .string(id),
                "addedAt": .int(addedAt),
            ]
            if let sourceId, !sourceId.isEmpty { obj["sourceId"] = .string(sourceId) }
            if let motionId, !motionId.isEmpty { obj["motionId"] = .string(motionId) }
            if isVideo == true { obj["isVideo"] = .bool(true) }
            if let poster, !poster.isEmpty { obj["poster"] = .string(poster) }
            if let emoji, !emoji.isEmpty { obj["emoji"] = .string(emoji) }
            if let tgPackId, !tgPackId.isEmpty { obj["tgPackId"] = .string(tgPackId) }
            if driveBacked == true { obj["driveBacked"] = .bool(true) }
            return .object(obj)
        }

        public init?(_ json: JSONValue) {
            guard let obj = json.objectValue,
                  let rawId = obj["id"]?.stringValue, !rawId.isEmpty else { return nil }
            let addedAt: Int64 = {
                switch obj["addedAt"] {
                case .int(let i): i
                case .double(let d) where d.isFinite: Int64(d)
                default: 0
                }
            }()
            self.init(
                id: rawId,
                sourceId: obj["sourceId"]?.stringValue?.nilIfEmpty,
                motionId: obj["motionId"]?.stringValue?.nilIfEmpty,
                isVideo: obj["isVideo"]?.boolValue == true ? true : nil,
                poster: obj["poster"]?.stringValue?.nilIfEmpty,
                emoji: obj["emoji"]?.stringValue?.nilIfEmpty,
                tgPackId: obj["tgPackId"]?.stringValue?.nilIfEmpty,
                driveBacked: obj["driveBacked"]?.boolValue == true ? true : nil,
                addedAt: addedAt
            )
        }
    }

    public struct StickerCollection: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        public var name: String
        public var createdAt: Int64
        public var stickers: [FavoriteSticker]

        public init(id: String, name: String, createdAt: Int64 = 0, stickers: [FavoriteSticker] = []) {
            self.id = id
            self.name = name
            self.createdAt = createdAt
            self.stickers = stickers
        }

        public var json: JSONValue {
            .object([
                "id": .string(id),
                "name": .string(name),
                "createdAt": .int(createdAt),
                "stickers": .array(stickers.map(\.json)),
            ])
        }

        public init?(_ json: JSONValue) {
            guard let obj = json.objectValue,
                  let rawId = obj["id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !rawId.isEmpty,
                  let rawName = obj["name"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !rawName.isEmpty else {
                return nil
            }
            let createdAt: Int64 = {
                switch obj["createdAt"] {
                case .int(let i): i
                case .double(let d) where d.isFinite: Int64(d)
                default: 0
                }
            }()
            let items = Stickers.readFavorites(from: obj["stickers"])
            self.init(
                id: rawId,
                name: String(rawName.prefix(Stickers.maxCollectionName)),
                createdAt: createdAt,
                stickers: Array(items.prefix(Stickers.maxCollectionStickers))
            )
        }
    }

    // MARK: - Sync JSON Codecs

    public static func readFavorites(from raw: JSONValue?) -> [FavoriteSticker] {
        guard let arr = raw?.arrayValue else { return [] }
        var out: [FavoriteSticker] = []
        var seen = Set<String>()
        for el in arr {
            guard let item = FavoriteSticker(el), seen.insert(item.id).inserted else { continue }
            out.append(item)
            if out.count >= maxFavorites { break }
        }
        return out
    }

    public static func encodeFavorites(_ list: [FavoriteSticker]) -> JSONValue {
        .array(list.prefix(maxFavorites).map(\.json))
    }

    public static func readCollections(from raw: JSONValue?) -> [StickerCollection] {
        guard let arr = raw?.arrayValue else { return [] }
        var out: [StickerCollection] = []
        var seen = Set<String>()
        for el in arr {
            guard let col = StickerCollection(el), seen.insert(col.id).inserted else { continue }
            out.append(col)
            if out.count >= maxCollections { break }
        }
        return out
    }

    public static func encodeCollections(_ list: [StickerCollection]) -> JSONValue {
        .array(list.prefix(maxCollections).map(\.json))
    }

    public static func readLabels(from raw: JSONValue?) -> [String: String] {
        guard let obj = raw?.objectValue else { return [:] }
        var out: [String: String] = [:]
        for (k, v) in obj {
            guard !k.isEmpty, let s = v.stringValue else { continue }
            let clean = String(s.trimmingCharacters(in: .whitespacesAndNewlines).prefix(maxLabelLength))
            if !clean.isEmpty { out[k] = clean }
        }
        return out
    }

    public static func encodeLabels(_ labels: [String: String]) -> JSONValue {
        .object(labels.mapValues(JSONValue.string))
    }

    public static func readTelegramEverywhere(from raw: JSONValue?) -> Bool {
        raw?.boolValue == true
    }

    // MARK: - Extraction & Recents

    /// Extracts a reusable sticker descriptor from a card if it is a pure sticker entry, else nil.
    public static func stickerOfCard(_ card: Card?, vault: Vault? = nil) -> FavoriteSticker? {
        guard let card, card.type == .note, !card.deleted, !card.isService, card.call == nil,
              card.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              card.morePages.isEmpty else { return nil }
        let blocks = (card.content["content"]?.arrayValue ?? []).filter { b in
            !(b["type"]?.stringValue == "paragraph" && Doc.plainText(["type": "doc", "content": [b]]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        guard blocks.count == 1, let first = blocks.first, let attrs = first["attrs"] else { return nil }

        let type = first["type"]?.stringValue ?? ""
        let look = attrs["look"]?.stringValue.flatMap(MediaLook.init(rawValue:))
        let emoji = attrs["emoji"]?.stringValue?.nilIfEmpty
        let tgFileId = attrs["tgFileId"]?.stringValue?.nilIfEmpty
        let stickerKey = attrs["stickerKey"]?.stringValue?.nilIfEmpty
        let sourceId = tgFileId.map { "tg:\($0)" } ?? stickerKey
        let isFromTelegram = tgFileId != nil
            || sourceId?.hasPrefix("tg:") == true
            || card.telegram != nil
            || vault?.chat?.telegram != nil
        let tgPackId = isFromTelegram ? "tg" : nil

        if type == "photo" {
            guard look == .sticker, let rawId = attrs["id"]?.stringValue, !rawId.isEmpty else { return nil }
            let facts = Doc.photoFacts(attrs)
            let displayId = Doc.displayPhotoId(rawId, facts: facts)
            let motionId = (facts.motion?.mime == StickerFile.animationMime) ? facts.motion?.id : nil
            return FavoriteSticker(
                id: displayId,
                sourceId: sourceId,
                motionId: motionId,
                emoji: emoji,
                tgPackId: tgPackId,
                addedAt: card.createdAt
            )
        }

        if type == "file", let file = Doc.files(first).first {
            let mimeLower = (file.mime ?? "").lowercased()
            let isAnimFile = mimeLower == StickerFile.animationMime
            guard look == .sticker || isAnimFile else { return nil }
            if file.isVideo {
                return FavoriteSticker(
                    id: file.id,
                    sourceId: sourceId,
                    isVideo: true,
                    poster: file.poster,
                    emoji: emoji,
                    tgPackId: tgPackId,
                    addedAt: card.createdAt
                )
            }
            if isAnimFile {
                return FavoriteSticker(
                    id: file.id,
                    sourceId: sourceId,
                    motionId: file.id,
                    emoji: emoji,
                    tgPackId: tgPackId,
                    addedAt: card.createdAt
                )
            }
            return FavoriteSticker(
                id: file.id,
                sourceId: sourceId,
                emoji: emoji,
                tgPackId: tgPackId,
                addedAt: card.createdAt
            )
        }
        return nil
    }

    private static func recentKey(card: Card, item: FavoriteSticker) -> String {
        if let src = item.sourceId, !src.isEmpty { return "src:\(src)" }
        let blocks = card.content["content"]?.arrayValue ?? []
        let first = blocks.first { let t = $0["type"]?.stringValue; return t == "photo" || t == "file" }
        let attrs = first?["attrs"]
        let w = attrs?["width"]?.intValue ?? 0
        let h = attrs?["height"]?.intValue ?? 0
        if item.isVideo == true, let f = first.flatMap({ Doc.files($0).first }), let sz = f.size, sz > 0 {
            return "vid:\(sz):\(w)x\(h):\(item.emoji ?? "")"
        }
        if let a = attrs, let m = Doc.photoFacts(a).motion, m.mime == StickerFile.animationMime, m.size > 0 {
            return "tgs:\(m.size):\(w)x\(h):\(item.emoji ?? "")"
        }
        return "id:\(item.id)"
    }

    /// Collects unique stickers recently sent by `accountId` across unlocked spaces, newest first.
    /// When `allowTelegram` is false, excludes `excludedVaults` (linked Telegram vaults) and Telegram-sourced stickers.
    public static func recentStickers(
        cards: [Card],
        accountId: String,
        lockedVaults: Set<String>,
        excludedVaults: Set<String> = [],
        allowTelegram: Bool = true,
        limit: Int = 40
    ) -> [FavoriteSticker] {
        var found: [FavoriteSticker] = []
        var seen = Set<String>()
        let sorted = cards.sorted { $0.createdAt > $1.createdAt }
        for card in sorted {
            if card.deleted || lockedVaults.contains(card.vaultId) { continue }
            if !allowTelegram && excludedVaults.contains(card.vaultId) { continue }
            if let author = card.author, author.id != accountId { continue }
            guard let item = stickerOfCard(card) else { continue }
            if !allowTelegram && (item.isTelegram || item.sourceId?.hasPrefix("tg:") == true) { continue }
            let key = recentKey(card: card, item: item)
            let idKey = "id:\(item.id)"
            if seen.contains(key) || seen.contains(idKey) { continue }
            seen.insert(key)
            seen.insert(idKey)
            found.append(item)
            if found.count >= limit { break }
        }
        return found
    }

    // MARK: - Visibility & Mutations

    /// Upgrades any matching unbacked Telegram entries in `list` to point at their Google Drive attachment copy.
    public static func upgradeBackedFavorites(
        _ list: [FavoriteSticker],
        sourceId: String,
        backed: FavoriteSticker
    ) -> (list: [FavoriteSticker], changed: Bool) {
        var changed = false
        let next = list.map { s -> FavoriteSticker in
            guard s.driveBacked != true, matchesFavorite(s, id: sourceId, sourceId: sourceId) else { return s }
            changed = true
            var copy = s
            copy.id = backed.id
            copy.sourceId = s.sourceId ?? sourceId
            if let mid = backed.motionId, !mid.isEmpty { copy.motionId = mid }
            if backed.isVideo == true { copy.isVideo = true }
            if let p = backed.poster, !p.isEmpty { copy.poster = p }
            copy.driveBacked = true
            return copy
        }
        return (next, changed)
    }

    /// Upgrades any matching unbacked Telegram entries across all collections to their Google Drive attachment copy.
    public static func upgradeBackedCollections(
        _ collections: [StickerCollection],
        sourceId: String,
        backed: FavoriteSticker
    ) -> (list: [StickerCollection], changed: Bool) {
        var changed = false
        let next = collections.map { col -> StickerCollection in
            let res = upgradeBackedFavorites(col.stickers, sourceId: sourceId, backed: backed)
            guard res.changed else { return col }
            changed = true
            var copy = col
            copy.stickers = res.list
            return copy
        }
        return (next, changed)
    }

    /// Filters saved stickers so Telegram pack stickers stay in linked Telegram chats unless opted in globally.
    public static func visibleSavedStickers(_ list: [FavoriteSticker], allowTelegram: Bool) -> [FavoriteSticker] {
        allowTelegram ? list : list.filter { !$0.isTelegram }
    }

    /// Filters collections for the current space: hides Telegram-only collections outside linked chats unless opted in.
    public static func visibleCollections(_ collections: [StickerCollection], allowTelegram: Bool) -> [StickerCollection] {
        if allowTelegram { return collections }
        var out: [StickerCollection] = []
        for col in collections {
            let local = col.stickers.filter { !$0.isTelegram }
            if col.stickers.isEmpty || !local.isEmpty {
                out.append(StickerCollection(id: col.id, name: col.name, createdAt: col.createdAt, stickers: local))
            }
        }
        return out
    }

    private static func matchesFavorite(_ s: FavoriteSticker, id: String, sourceId: String?) -> Bool {
        if s.id == id { return true }
        if let src = sourceId, !src.isEmpty, s.id == src || s.sourceId == src { return true }
        if let sSrc = s.sourceId, !sSrc.isEmpty, sSrc == id { return true }
        return false
    }

    public static func isFavorite(_ list: [FavoriteSticker], id: String, sourceId: String? = nil) -> Bool {
        list.contains { matchesFavorite($0, id: id, sourceId: sourceId) }
    }

    public static func toggleFavorite(
        _ list: [FavoriteSticker],
        item: FavoriteSticker,
        now: Int64 = Repository.milliseconds()
    ) -> (list: [FavoriteSticker], added: Bool) {
        if list.contains(where: { matchesFavorite($0, id: item.id, sourceId: item.sourceId) }) {
            return (list.filter { !matchesFavorite($0, id: item.id, sourceId: item.sourceId) }, false)
        }
        var fresh = item
        fresh.addedAt = now
        return (Array(([fresh] + list).prefix(maxFavorites)), true)
    }

    public static func createCollection(
        _ list: [StickerCollection],
        name: String,
        initial: FavoriteSticker? = nil,
        now: Int64 = Repository.milliseconds(),
        id: String = UUID().uuidString.lowercased()
    ) -> (list: [StickerCollection], collection: StickerCollection?) {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(maxCollectionName))
        guard !clean.isEmpty, list.count < maxCollections else { return (list, nil) }
        var initialItems: [FavoriteSticker] = []
        if var initItem = initial {
            initItem.addedAt = now
            initialItems = [initItem]
        }
        let col = StickerCollection(id: id, name: clean, createdAt: now, stickers: initialItems)
        return (list + [col], col)
    }

    public static func renameCollection(_ list: [StickerCollection], id: String, name: String) -> [StickerCollection] {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(maxCollectionName))
        guard !clean.isEmpty else { return list }
        return list.map { c in
            guard c.id == id else { return c }
            var copy = c
            copy.name = clean
            return copy
        }
    }

    public static func deleteCollection(_ list: [StickerCollection], id: String) -> [StickerCollection] {
        list.filter { $0.id != id }
    }

    public static func isInCollection(_ col: StickerCollection, stickerId: String, sourceId: String? = nil) -> Bool {
        col.stickers.contains { matchesFavorite($0, id: stickerId, sourceId: sourceId) }
    }

    public static func toggleInCollection(
        _ list: [StickerCollection],
        collectionId: String,
        item: FavoriteSticker,
        now: Int64 = Repository.milliseconds()
    ) -> (list: [StickerCollection], added: Bool) {
        var added = false
        let next = list.map { col -> StickerCollection in
            guard col.id == collectionId else { return col }
            var copy = col
            if col.stickers.contains(where: { matchesFavorite($0, id: item.id, sourceId: item.sourceId) }) {
                added = false
                copy.stickers = col.stickers.filter { !matchesFavorite($0, id: item.id, sourceId: item.sourceId) }
            } else {
                added = true
                var fresh = item
                fresh.addedAt = now
                copy.stickers = Array(([fresh] + col.stickers).prefix(maxCollectionStickers))
            }
            return copy
        }
        return (next, added)
    }

    private static func moveItem<T: Identifiable>(_ list: [T], id: T.ID, delta: Int) -> [T] {
        guard let from = list.firstIndex(where: { $0.id == id }) else { return list }
        let to = from + delta
        guard to >= 0, to < list.count, to != from else { return list }
        var next = list
        let moved = next.remove(at: from)
        next.insert(moved, at: to)
        return next
    }

    public static func moveCollection(_ list: [StickerCollection], id: String, delta: Int) -> [StickerCollection] {
        moveItem(list, id: id, delta: delta)
    }

    public static func moveFavorite(_ list: [FavoriteSticker], stickerId: String, delta: Int) -> [FavoriteSticker] {
        moveItem(list, id: stickerId, delta: delta)
    }

    public static func moveInCollection(_ list: [StickerCollection], collectionId: String, stickerId: String, delta: Int) -> [StickerCollection] {
        list.map { col in
            guard col.id == collectionId else { return col }
            var copy = col
            copy.stickers = moveItem(col.stickers, id: stickerId, delta: delta)
            return copy
        }
    }

    public static func withLabel(_ labels: [String: String], key: String, label: String) -> [String: String] {
        var next = labels
        let clean = String(label.trimmingCharacters(in: .whitespacesAndNewlines).prefix(maxLabelLength))
        if clean.isEmpty {
            next.removeValue(forKey: key)
        } else {
            next[key] = clean
        }
        return next
    }

    // MARK: - Search & Shortcode Matching

    private static func normEmoji(_ s: String) -> String {
        s.replacingOccurrences(of: "\u{FE0F}", with: "")
    }

    /// Matches a sticker against a query using custom label, pack title, direct emoji, or keyword-resolved emojis.
    public static func matchesQuery(
        emoji: String?,
        label: String?,
        packTitle: String? = nil,
        query: String,
        matchingEmojis: [String] = []
    ) -> Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return true }
        let terms = q.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        if let label = label?.lowercased(), !label.isEmpty, terms.allSatisfy({ label.contains($0) }) {
            return true
        }
        if let packTitle = packTitle?.lowercased(), !packTitle.isEmpty, terms.allSatisfy({ packTitle.contains($0) }) {
            return true
        }
        guard let rawEmoji = emoji, !rawEmoji.isEmpty else { return false }
        let norm = normEmoji(rawEmoji)
        if norm.contains(normEmoji(q)) { return true }
        return matchingEmojis.contains { candidate in
            let nc = normEmoji(candidate)
            return !nc.isEmpty && norm.contains(nc)
        }
    }

    /// Detects a `:shortcode` emoji query at the end of `text` (at least 2 chars after `:`, preceded by start or whitespace).
    /// Returns the query (without `:`) and the total token length (including `:`).
    public static func emojiShortcodeQuery(in text: String) -> (query: String, tokenLength: Int)? {
        guard !text.isEmpty else { return nil }
        guard let lastWord = text.split(separator: " ", omittingEmptySubsequences: false).last?
            .split(separator: "\n", omittingEmptySubsequences: false).last else { return nil }
        guard lastWord.hasPrefix(":"), lastWord.count >= 3 else { return nil }
        let query = String(lastWord.dropFirst())
        // Ignore URLs/times like "10:30" or completed ":smile:" (ending in colon).
        guard !query.contains(":"),
              query.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" || $0 == "+" }) else {
            return nil
        }
        return (query, lastWord.count)
    }
}
