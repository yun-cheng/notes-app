import Foundation
import NotesKit
import Observation

/// Per-account sticker favorites, custom collections, search labels, recent emoji,
/// opt-in Telegram sticker scope, and cross-device sync via `Drafts` (`kind: "stickers"`).
@MainActor
@Observable
final class StickerStore {
    private(set) var accountId = ""
    private(set) var favorites: [Stickers.FavoriteSticker] = []
    private(set) var collections: [Stickers.StickerCollection] = []
    private(set) var labels: [String: String] = [:]
    private(set) var telegramStickersEverywhere = false
    private(set) var recentEmoji: [String] = []

    /// Cached Telegram sticker packs & faved stickers loaded lazily when connected.
    private(set) var telegramPacks: [TelegramMtProtoClient.TelegramStickerSetSummary] = []
    private(set) var telegramFaved: [TelegramMtProtoClient.TelegramStickerDoc] = []
    private(set) var telegramPackDocs: [Int64: [TelegramMtProtoClient.TelegramStickerDoc]] = [:]
    private(set) var loadingTelegramPacks = false
    private(set) var loadingTelegramPackIds: Set<Int64> = []

    @ObservationIgnored private var tgBlobCache: [String: Data] = [:]

    private struct LocalState: Codable {
        var favorites: [Stickers.FavoriteSticker] = []
        var collections: [Stickers.StickerCollection] = []
        var labels: [String: String] = [:]
        var telegramStickersEverywhere: Bool = false
        var recentEmoji: [String] = []
    }

    private static func storeKey(for accountId: String) -> String {
        AppBuild.kept("stickers-state:\(accountId)")
    }

    func load(accountId: String) {
        self.accountId = accountId
        telegramPacks = []
        telegramFaved = []
        telegramPackDocs = [:]
        tgBlobCache = [:]
        guard !accountId.isEmpty else {
            favorites = []
            collections = []
            labels = [:]
            telegramStickersEverywhere = false
            recentEmoji = []
            return
        }
        if let data = UserDefaults.standard.data(forKey: Self.storeKey(for: accountId)),
           let decoded = try? JSONDecoder().decode(LocalState.self, from: data) {
            favorites = decoded.favorites
            collections = decoded.collections
            labels = decoded.labels
            telegramStickersEverywhere = decoded.telegramStickersEverywhere
            recentEmoji = decoded.recentEmoji
        } else {
            favorites = []
            collections = []
            labels = [:]
            telegramStickersEverywhere = false
            recentEmoji = []
        }
        hydrateFromDrafts()
    }

    func forget(accountId: String) {
        UserDefaults.standard.removeObject(forKey: Self.storeKey(for: accountId))
        if self.accountId == accountId {
            self.accountId = ""
            favorites = []
            collections = []
            labels = [:]
            telegramStickersEverywhere = false
            recentEmoji = []
            telegramPacks = []
            telegramFaved = []
            telegramPackDocs = [:]
            tgBlobCache = [:]
        }
    }

    private func persistLocal() {
        guard !accountId.isEmpty else { return }
        let state = LocalState(
            favorites: favorites,
            collections: collections,
            labels: labels,
            telegramStickersEverywhere: telegramStickersEverywhere,
            recentEmoji: recentEmoji
        )
        if let data = try? JSONEncoder().encode(state) {
            UserDefaults.standard.set(data, forKey: Self.storeKey(for: accountId))
        }
    }

    /// Hydrates synced sticker metadata from `Drafts` (`kind: "stickers"`), seeding remote once from local if empty.
    func hydrateFromDrafts() {
        guard !accountId.isEmpty else { return }
        let remote = Drafts.shared.list(Stickers.draftsKind)
        var changed = false

        if let rawFavs = remote[Stickers.favoritesKey] {
            let parsed = Stickers.readFavorites(from: rawFavs)
            if parsed != favorites { favorites = parsed; changed = true }
        } else if !favorites.isEmpty {
            Drafts.shared.set(Stickers.draftsKind, Stickers.favoritesKey, Stickers.encodeFavorites(favorites))
        }

        if let rawCols = remote[Stickers.collectionsKey] {
            let parsed = Stickers.readCollections(from: rawCols)
            if parsed != collections { collections = parsed; changed = true }
        } else if !collections.isEmpty {
            Drafts.shared.set(Stickers.draftsKind, Stickers.collectionsKey, Stickers.encodeCollections(collections))
        }

        if let rawLabels = remote[Stickers.labelsKey] {
            let parsed = Stickers.readLabels(from: rawLabels)
            if parsed != labels { labels = parsed; changed = true }
        } else if !labels.isEmpty {
            Drafts.shared.set(Stickers.draftsKind, Stickers.labelsKey, Stickers.encodeLabels(labels))
        }

        if let rawEvery = remote[Stickers.tgEverywhereKey] {
            let parsed = Stickers.readTelegramEverywhere(from: rawEvery)
            if parsed != telegramStickersEverywhere { telegramStickersEverywhere = parsed; changed = true }
        } else if telegramStickersEverywhere {
            Drafts.shared.set(Stickers.draftsKind, Stickers.tgEverywhereKey, .bool(true))
        }

        if changed { persistLocal() }
    }

    /// Applies a live cross-device update from `Drafts` (`kind == "stickers"`).
    func applyRemoteDraft(key: String, value: JSONValue?) {
        guard !accountId.isEmpty, let value else { return }
        switch key {
        case Stickers.favoritesKey:
            let next = Stickers.readFavorites(from: value)
            if next != favorites { favorites = next; persistLocal() }
        case Stickers.collectionsKey:
            let next = Stickers.readCollections(from: value)
            if next != collections { collections = next; persistLocal() }
        case Stickers.labelsKey:
            let next = Stickers.readLabels(from: value)
            if next != labels { labels = next; persistLocal() }
        case Stickers.tgEverywhereKey:
            let next = Stickers.readTelegramEverywhere(from: value)
            if next != telegramStickersEverywhere { telegramStickersEverywhere = next; persistLocal() }
        default:
            break
        }
    }

    // MARK: - Mutations

    func recordEmoji(_ emoji: String) {
        guard !emoji.isEmpty else { return }
        var next = recentEmoji.filter { $0 != emoji }
        next.insert(emoji, at: 0)
        if next.count > 24 { next = Array(next.prefix(24)) }
        recentEmoji = next
        persistLocal()
    }

    @discardableResult
    func toggleFavorite(_ item: Stickers.FavoriteSticker) -> Bool {
        let res = Stickers.toggleFavorite(favorites, item: item)
        favorites = res.list
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.favoritesKey, Stickers.encodeFavorites(favorites))
        return res.added
    }

    func moveFavorite(_ stickerId: String, delta: Int) {
        let next = Stickers.moveFavorite(favorites, stickerId: stickerId, delta: delta)
        guard next != favorites else { return }
        favorites = next
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.favoritesKey, Stickers.encodeFavorites(favorites))
    }

    @discardableResult
    func createCollection(name: String, initial: Stickers.FavoriteSticker? = nil) -> Stickers.StickerCollection? {
        let res = Stickers.createCollection(collections, name: name, initial: initial)
        guard let created = res.collection else { return nil }
        collections = res.list
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.collectionsKey, Stickers.encodeCollections(collections))
        return created
    }

    func renameCollection(id: String, name: String) {
        let next = Stickers.renameCollection(collections, id: id, name: name)
        guard next != collections else { return }
        collections = next
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.collectionsKey, Stickers.encodeCollections(collections))
    }

    func deleteCollection(id: String) {
        let next = Stickers.deleteCollection(collections, id: id)
        guard next != collections else { return }
        collections = next
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.collectionsKey, Stickers.encodeCollections(collections))
    }

    @discardableResult
    func toggleInCollection(collectionId: String, item: Stickers.FavoriteSticker) -> Bool {
        let res = Stickers.toggleInCollection(collections, collectionId: collectionId, item: item)
        collections = res.list
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.collectionsKey, Stickers.encodeCollections(collections))
        return res.added
    }

    func moveCollection(id: String, delta: Int) {
        let next = Stickers.moveCollection(collections, id: id, delta: delta)
        guard next != collections else { return }
        collections = next
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.collectionsKey, Stickers.encodeCollections(collections))
    }

    func moveInCollection(collectionId: String, stickerId: String, delta: Int) {
        let next = Stickers.moveInCollection(collections, collectionId: collectionId, stickerId: stickerId, delta: delta)
        guard next != collections else { return }
        collections = next
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.collectionsKey, Stickers.encodeCollections(collections))
    }

    func setLabel(forKey key: String, label: String) {
        let next = Stickers.withLabel(labels, key: key, label: label)
        guard next != labels else { return }
        labels = next
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.labelsKey, Stickers.encodeLabels(labels))
    }

    func setTelegramStickersEverywhere(_ enabled: Bool) {
        guard telegramStickersEverywhere != enabled else { return }
        telegramStickersEverywhere = enabled
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.tgEverywhereKey, .bool(enabled))
    }

    // MARK: - Telegram Sticker Packs (Lazy + Cached)

    func loadTelegramPacksIfNeeded(telegram: TelegramLiveService, force: Bool = false) async {
        guard telegram.isConnected else { return }
        if !force && (!telegramPacks.isEmpty || loadingTelegramPacks) { return }
        loadingTelegramPacks = true
        defer { loadingTelegramPacks = false }
        async let packsTask = telegram.fetchStickerPacks()
        async let favedTask = telegram.fetchFavedStickers()
        let (packs, faved) = await (packsTask, favedTask)
        telegramPacks = packs
        telegramFaved = faved
    }

    func loadTelegramPack(_ pack: TelegramMtProtoClient.TelegramStickerSetSummary, telegram: TelegramLiveService) async {
        guard telegram.isConnected else { return }
        if telegramPackDocs[pack.id] != nil || loadingTelegramPackIds.contains(pack.id) { return }
        loadingTelegramPackIds.insert(pack.id)
        defer { loadingTelegramPackIds.remove(pack.id) }
        let docs = await telegram.fetchStickerSet(setId: pack.id, accessHash: pack.accessHash)
        telegramPackDocs[pack.id] = docs
    }

    func telegramStickerThumb(_ doc: TelegramMtProtoClient.TelegramStickerDoc, telegram: TelegramLiveService) async -> Data? {
        let key = "thumb:\(doc.id)"
        if let hit = tgBlobCache[key] { return hit }
        if let disk = Self.readDiskCache(key: key) {
            tgBlobCache[key] = disk
            return disk
        }
        let loc = doc.thumbLocation ?? (!doc.isAnimated && !doc.isVideo ? doc.fileLocation : nil)
        guard let loc, let data = await telegram.downloadStickerBytes(dcId: doc.dcId, location: loc, maxBytes: 2 * 1024 * 1024) else {
            return nil
        }
        tgBlobCache[key] = data
        Self.writeDiskCache(key: key, data: data)
        return data
    }

    func telegramStickerFull(_ doc: TelegramMtProtoClient.TelegramStickerDoc, telegram: TelegramLiveService) async -> Data? {
        let key = "full:\(doc.id)"
        if let hit = tgBlobCache[key] { return hit }
        if let disk = Self.readDiskCache(key: key) {
            tgBlobCache[key] = disk
            return disk
        }
        guard let data = await telegram.downloadStickerBytes(dcId: doc.dcId, location: doc.fileLocation, maxBytes: 6 * 1024 * 1024) else {
            return nil
        }
        tgBlobCache[key] = data
        Self.writeDiskCache(key: key, data: data)
        return data
    }

    private static var diskCacheDir: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appending(path: "tg-stickers", directoryHint: .isDirectory)
    }

    private static func readDiskCache(key: String) -> Data? {
        let safe = key.replacingOccurrences(of: ":", with: "_")
        let url = diskCacheDir.appending(path: safe)
        return try? Data(contentsOf: url)
    }

    private static func writeDiskCache(key: String, data: Data) {
        let dir = diskCacheDir
        let safe = key.replacingOccurrences(of: ":", with: "_")
        let url = dir.appending(path: safe)
        Task.detached(priority: .utility) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try? data.write(to: url, options: .atomic)
        }
    }
}
