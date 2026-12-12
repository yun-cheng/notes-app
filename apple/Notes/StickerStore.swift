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

    @ObservationIgnored private let tgBlobCache: NSCache<NSString, NSData> = {
        let c = NSCache<NSString, NSData>()
        c.totalCostLimit = 32 * 1024 * 1024
        return c
    }()
    @ObservationIgnored private var generation: UInt64 = 0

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
        generation &+= 1
        self.accountId = accountId
        telegramPacks = []
        telegramFaved = []
        telegramPackDocs = [:]
        loadingTelegramPacks = false
        loadingTelegramPackIds = []
        tgBlobCache.removeAllObjects()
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
    }

    func forget(accountId: String) {
        UserDefaults.standard.removeObject(forKey: Self.storeKey(for: accountId))
        if !accountId.isEmpty {
            let dir = Self.diskCacheDir(for: accountId)
            Task.detached(priority: .utility) { try? FileManager.default.removeItem(at: dir) }
        }
        if self.accountId == accountId {
            generation &+= 1
            self.accountId = ""
            favorites = []
            collections = []
            labels = [:]
            telegramStickersEverywhere = false
            recentEmoji = []
            telegramPacks = []
            telegramFaved = []
            telegramPackDocs = [:]
            loadingTelegramPacks = false
            loadingTelegramPackIds = []
            tgBlobCache.removeAllObjects()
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

    /// Reads any already-cached remote sticker drafts into local state (does not write back to `Drafts`).
    func hydrateFromCachedDrafts() {
        guard !accountId.isEmpty, Drafts.shared.accountId == accountId else { return }
        let remote = Drafts.shared.list(Stickers.draftsKind)
        var changed = false

        if let rawFavs = remote[Stickers.favoritesKey] {
            let parsed = Stickers.readFavorites(from: rawFavs)
            if parsed != favorites { favorites = parsed; changed = true }
        }
        if let rawCols = remote[Stickers.collectionsKey] {
            let parsed = Stickers.readCollections(from: rawCols)
            if parsed != collections { collections = parsed; changed = true }
        }
        if let rawLabels = remote[Stickers.labelsKey] {
            let parsed = Stickers.readLabels(from: rawLabels)
            if parsed != labels { labels = parsed; changed = true }
        }
        if let rawEvery = remote[Stickers.tgEverywhereKey] {
            let parsed = Stickers.readTelegramEverywhere(from: rawEvery)
            if parsed != telegramStickersEverywhere { telegramStickersEverywhere = parsed; changed = true }
        }

        if changed { persistLocal() }
    }

    /// Seeds empty remote sticker keys from local state once after the initial `Drafts.shared.sync()` completes,
    /// so local-only pre-sync edits never overwrite newer remote data before the first pull.
    func seedEmptyDraftsIfNeeded() {
        guard !accountId.isEmpty, Drafts.shared.accountId == accountId else { return }
        let remote = Drafts.shared.list(Stickers.draftsKind)
        if remote[Stickers.favoritesKey] == nil && !favorites.isEmpty {
            Drafts.shared.set(Stickers.draftsKind, Stickers.favoritesKey, Stickers.encodeFavorites(favorites))
        }
        if remote[Stickers.collectionsKey] == nil && !collections.isEmpty {
            Drafts.shared.set(Stickers.draftsKind, Stickers.collectionsKey, Stickers.encodeCollections(collections))
        }
        if remote[Stickers.labelsKey] == nil && !labels.isEmpty {
            Drafts.shared.set(Stickers.draftsKind, Stickers.labelsKey, Stickers.encodeLabels(labels))
        }
        if remote[Stickers.tgEverywhereKey] == nil && telegramStickersEverywhere {
            Drafts.shared.set(Stickers.draftsKind, Stickers.tgEverywhereKey, .bool(true))
        }
    }

    /// Applies a live cross-device update from `Drafts` (`kind == "stickers"`).
    func applyRemoteDraft(key: String, value: JSONValue?) {
        guard !accountId.isEmpty else { return }
        switch key {
        case Stickers.favoritesKey:
            let next = value.map { Stickers.readFavorites(from: $0) } ?? []
            if next != favorites { favorites = next; persistLocal() }
        case Stickers.collectionsKey:
            let next = value.map { Stickers.readCollections(from: $0) } ?? []
            if next != collections { collections = next; persistLocal() }
        case Stickers.labelsKey:
            let next = value.map { Stickers.readLabels(from: $0) } ?? [:]
            if next != labels { labels = next; persistLocal() }
        case Stickers.tgEverywhereKey:
            let next = value.map { Stickers.readTelegramEverywhere(from: $0) } ?? false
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
        guard telegram.isConnected, !accountId.isEmpty else { return }
        if !force && (!telegramPacks.isEmpty || loadingTelegramPacks) { return }
        let expectedAccount = accountId
        let gen = generation
        loadingTelegramPacks = true
        defer {
            if accountId == expectedAccount && generation == gen { loadingTelegramPacks = false }
        }
        async let packsTask = telegram.fetchStickerPacks()
        async let favedTask = telegram.fetchFavedStickers()
        let (packs, faved) = await (packsTask, favedTask)
        guard accountId == expectedAccount && generation == gen else { return }
        telegramPacks = packs
        telegramFaved = faved
    }

    func loadTelegramPack(_ pack: TelegramMtProtoClient.TelegramStickerSetSummary, telegram: TelegramLiveService) async {
        guard telegram.isConnected, !accountId.isEmpty else { return }
        if telegramPackDocs[pack.id] != nil || loadingTelegramPackIds.contains(pack.id) { return }
        let expectedAccount = accountId
        let gen = generation
        loadingTelegramPackIds.insert(pack.id)
        defer {
            if accountId == expectedAccount && generation == gen { loadingTelegramPackIds.remove(pack.id) }
        }
        let docs = await telegram.fetchStickerSet(setId: pack.id, accessHash: pack.accessHash)
        guard accountId == expectedAccount && generation == gen else { return }
        telegramPackDocs[pack.id] = docs
    }

    func telegramStickerThumb(_ doc: TelegramMtProtoClient.TelegramStickerDoc, telegram: TelegramLiveService) async -> Data? {
        guard !accountId.isEmpty else { return nil }
        let expectedAccount = accountId
        let gen = generation
        let key = "thumb:\(doc.id)"
        let nsKey = "\(expectedAccount):\(key)" as NSString
        if let hit = tgBlobCache.object(forKey: nsKey) { return hit as Data }
        if let disk = await Self.readDiskCache(accountId: expectedAccount, key: key) {
            if accountId == expectedAccount && generation == gen {
                tgBlobCache.setObject(disk as NSData, forKey: nsKey, cost: disk.count)
                return disk
            }
            return nil
        }
        let loc = doc.thumbLocation ?? (!doc.isAnimated && !doc.isVideo ? doc.fileLocation : nil)
        guard let loc, let data = await telegram.downloadStickerBytes(dcId: doc.dcId, location: loc, maxBytes: 2 * 1024 * 1024) else {
            return nil
        }
        guard accountId == expectedAccount && generation == gen else { return nil }
        tgBlobCache.setObject(data as NSData, forKey: nsKey, cost: data.count)
        Self.writeDiskCache(accountId: expectedAccount, key: key, data: data)
        return data
    }

    func telegramStickerFull(_ doc: TelegramMtProtoClient.TelegramStickerDoc, telegram: TelegramLiveService) async -> Data? {
        guard !accountId.isEmpty else { return nil }
        let expectedAccount = accountId
        let gen = generation
        let key = "full:\(doc.id)"
        let nsKey = "\(expectedAccount):\(key)" as NSString
        if let hit = tgBlobCache.object(forKey: nsKey) { return hit as Data }
        if let disk = await Self.readDiskCache(accountId: expectedAccount, key: key) {
            if accountId == expectedAccount && generation == gen {
                tgBlobCache.setObject(disk as NSData, forKey: nsKey, cost: disk.count)
                return disk
            }
            return nil
        }
        guard let data = await telegram.downloadStickerBytes(dcId: doc.dcId, location: doc.fileLocation, maxBytes: 6 * 1024 * 1024) else {
            return nil
        }
        guard accountId == expectedAccount && generation == gen else { return nil }
        tgBlobCache.setObject(data as NSData, forKey: nsKey, cost: data.count)
        Self.writeDiskCache(accountId: expectedAccount, key: key, data: data)
        return data
    }

    /// Resolves a synced Telegram favorite (`sourceId == "tg:<docId>"`) against loaded Telegram faves / packs.
    func telegramDoc(forSaved item: Stickers.FavoriteSticker) -> TelegramMtProtoClient.TelegramStickerDoc? {
        guard let sid = item.sourceId, sid.hasPrefix("tg:"), let docId = Int64(sid.dropFirst(3)) else { return nil }
        if let hit = telegramFaved.first(where: { $0.id == docId }) { return hit }
        for docs in telegramPackDocs.values {
            if let hit = docs.first(where: { $0.id == docId }) { return hit }
        }
        return nil
    }

    private static func diskCacheDir(for accountId: String) -> URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let safeAccount = accountId.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "..", with: "_")
        return base.appending(path: "tg-stickers", directoryHint: .isDirectory)
            .appending(path: safeAccount, directoryHint: .isDirectory)
    }

    private static func readDiskCache(accountId: String, key: String) async -> Data? {
        let safe = key.replacingOccurrences(of: ":", with: "_")
        let url = diskCacheDir(for: accountId).appending(path: safe)
        return await Task.detached(priority: .utility) { try? Data(contentsOf: url) }.value
    }

    private static func writeDiskCache(accountId: String, key: String, data: Data) {
        let dir = diskCacheDir(for: accountId)
        let safe = key.replacingOccurrences(of: ":", with: "_")
        let url = dir.appending(path: safe)
        Task.detached(priority: .utility) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try? data.write(to: url, options: .atomic)
        }
    }
}
