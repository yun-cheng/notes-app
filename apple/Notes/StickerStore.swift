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
    private(set) var lastPickerMode: String = "emoji"

    /// Cached Telegram sticker packs & faved stickers loaded lazily when connected.
    private(set) var telegramPacks: [TelegramMtProtoClient.TelegramStickerSetSummary] = []
    private(set) var telegramFaved: [TelegramMtProtoClient.TelegramStickerDoc] = []
    private(set) var telegramPackDocs: [Int64: [TelegramMtProtoClient.TelegramStickerDoc]] = [:]
    private(set) var loadedTelegramPacks = false
    private(set) var loadingTelegramPacks = false
    private(set) var telegramPacksError: String? = nil
    private(set) var loadingTelegramPackIds: Set<Int64> = []
    private(set) var telegramPackErrors: Set<Int64> = []

    private let tgBlobCache: NSCache<NSString, NSData> = {
        let c = NSCache<NSString, NSData>()
        c.totalCostLimit = 32 * 1024 * 1024
        return c
    }()
    @ObservationIgnored private var generation: UInt64 = 0
    @ObservationIgnored private var packsLoadTask: Task<Void, Never>?
    @ObservationIgnored private var packLoadTasks: [Int64: Task<Void, Never>] = [:]

    private struct LocalState: Codable {
        var favorites: [Stickers.FavoriteSticker] = []
        var collections: [Stickers.StickerCollection] = []
        var labels: [String: String] = [:]
        var telegramStickersEverywhere: Bool = false
        var recentEmoji: [String] = []
        var lastPickerMode: String? = nil
    }

    private struct CachedTelegramCatalog: Codable, Sendable {
        var packs: [TelegramMtProtoClient.TelegramStickerSetSummary] = []
        var faved: [TelegramMtProtoClient.TelegramStickerDoc] = []
        var packDocs: [Int64: [TelegramMtProtoClient.TelegramStickerDoc]] = [:]
    }

    private static let maxRecentEmoji = 24

    private static func storeKey(for accountId: String) -> String {
        AppBuild.kept("stickers-state:\(accountId)")
    }

    func load(accountId: String) {
        self.accountId = accountId
        resetTelegramCache()
        if !accountId.isEmpty {
            let acct = accountId
            let gen = generation
            Task { @MainActor [weak self] in
                guard let self, let catalog = await Self.readCatalogDiskCache(accountId: acct) else { return }
                guard self.accountId == acct && self.generation == gen else { return }
                if self.telegramPacks.isEmpty && !catalog.packs.isEmpty { self.telegramPacks = catalog.packs }
                if self.telegramFaved.isEmpty && !catalog.faved.isEmpty { self.telegramFaved = catalog.faved }
                for (pid, docs) in catalog.packDocs where self.telegramPackDocs[pid] == nil && !docs.isEmpty {
                    self.telegramPackDocs[pid] = docs
                }
            }
        }
        guard !accountId.isEmpty,
              let data = UserDefaults.standard.data(forKey: Self.storeKey(for: accountId)),
              let decoded = try? JSONDecoder().decode(LocalState.self, from: data) else {
            apply(LocalState())
            return
        }
        apply(decoded)
    }

    func forget(accountId: String) {
        UserDefaults.standard.removeObject(forKey: Self.storeKey(for: accountId))
        if !accountId.isEmpty {
            let dir = Self.diskCacheDir(for: accountId)
            Task.detached(priority: .utility) { try? FileManager.default.removeItem(at: dir) }
        }
        if self.accountId == accountId {
            self.accountId = ""
            apply(LocalState())
            resetTelegramCache()
        }
    }

    private func apply(_ state: LocalState) {
        favorites = state.favorites
        collections = state.collections
        labels = state.labels
        telegramStickersEverywhere = state.telegramStickersEverywhere
        recentEmoji = state.recentEmoji
        lastPickerMode = (state.lastPickerMode == "stickers") ? "stickers" : "emoji"
    }

    func resetTelegramCache(clearDisk: Bool = false) {
        generation &+= 1
        packsLoadTask?.cancel()
        packsLoadTask = nil
        for t in packLoadTasks.values { t.cancel() }
        packLoadTasks.removeAll()
        telegramPacks = []
        telegramFaved = []
        telegramPackDocs = [:]
        loadedTelegramPacks = false
        loadingTelegramPacks = false
        telegramPacksError = nil
        loadingTelegramPackIds = []
        telegramPackErrors = []
        tgBlobCache.removeAllObjects()
        if clearDisk && !accountId.isEmpty {
            let dir = Self.diskCacheDir(for: accountId)
            Task.detached(priority: .utility) { try? FileManager.default.removeItem(at: dir) }
        }
    }

    /// Keeps favorites here and sends them to the account's other devices.
    private func saveFavorites() {
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.favoritesKey, Stickers.encodeFavorites(favorites))
    }

    /// Keeps collections here and sends them to the account's other devices.
    private func saveCollections() {
        persistLocal()
        Drafts.shared.set(Stickers.draftsKind, Stickers.collectionsKey, Stickers.encodeCollections(collections))
    }

    private func persistLocal() {
        guard !accountId.isEmpty else { return }
        let state = LocalState(
            favorites: favorites,
            collections: collections,
            labels: labels,
            telegramStickersEverywhere: telegramStickersEverywhere,
            recentEmoji: recentEmoji,
            lastPickerMode: lastPickerMode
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

    func setLastPickerMode(_ mode: String) {
        let normalized = (mode == "stickers") ? "stickers" : "emoji"
        guard lastPickerMode != normalized else { return }
        lastPickerMode = normalized
        persistLocal()
    }

    func recordEmoji(_ emoji: String) {
        guard !emoji.isEmpty else { return }
        var next = recentEmoji.filter { $0 != emoji }
        next.insert(emoji, at: 0)
        if next.count > Self.maxRecentEmoji { next = Array(next.prefix(Self.maxRecentEmoji)) }
        recentEmoji = next
        persistLocal()
    }

    @discardableResult
    func toggleFavorite(_ item: Stickers.FavoriteSticker) -> Bool {
        let res = Stickers.toggleFavorite(favorites, item: item)
        favorites = res.list
        saveFavorites()
        return res.added
    }

    func moveFavorite(_ stickerId: String, delta: Int) {
        let next = Stickers.moveFavorite(favorites, stickerId: stickerId, delta: delta)
        guard next != favorites else { return }
        favorites = next
        saveFavorites()
    }

    @discardableResult
    func createCollection(name: String, initial: Stickers.FavoriteSticker? = nil) -> Stickers.StickerCollection? {
        let res = Stickers.createCollection(collections, name: name, initial: initial)
        guard let created = res.collection else { return nil }
        collections = res.list
        saveCollections()
        return created
    }

    func renameCollection(id: String, name: String) {
        let next = Stickers.renameCollection(collections, id: id, name: name)
        guard next != collections else { return }
        collections = next
        saveCollections()
    }

    func deleteCollection(id: String) {
        let next = Stickers.deleteCollection(collections, id: id)
        guard next != collections else { return }
        collections = next
        saveCollections()
    }

    @discardableResult
    func toggleInCollection(collectionId: String, item: Stickers.FavoriteSticker) -> Bool {
        let res = Stickers.toggleInCollection(collections, collectionId: collectionId, item: item)
        collections = res.list
        saveCollections()
        return res.added
    }

    func moveCollection(id: String, delta: Int) {
        let next = Stickers.moveCollection(collections, id: id, delta: delta)
        guard next != collections else { return }
        collections = next
        saveCollections()
    }

    func moveInCollection(collectionId: String, stickerId: String, delta: Int) {
        let next = Stickers.moveInCollection(collections, collectionId: collectionId, stickerId: stickerId, delta: delta)
        guard next != collections else { return }
        collections = next
        saveCollections()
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

    /// Upgrades any matching unbacked Telegram entries across Favorites and Collections to their Google Drive attachment copy.
    func upgradeBackedTelegramSticker(sourceId: String, backed: Stickers.FavoriteSticker) {
        let favUp = Stickers.upgradeBackedFavorites(favorites, sourceId: sourceId, backed: backed)
        if favUp.changed {
            favorites = favUp.list
            saveFavorites()
        }
        let colUp = Stickers.upgradeBackedCollections(collections, sourceId: sourceId, backed: backed)
        if colUp.changed {
            collections = colUp.list
            saveCollections()
        }
    }

    // MARK: - Telegram Sticker Packs (Lazy + Cached)

    func loadTelegramPacksIfNeeded(telegram: TelegramLiveService, force: Bool = false) async {
        guard telegram.isConnected, !accountId.isEmpty else { return }
        if let existing = packsLoadTask {
            await existing.value
            return
        }
        if !force && loadedTelegramPacks { return }
        let expectedAccount = accountId
        let gen = generation
        loadingTelegramPacks = true
        telegramPacksError = nil
        let task = Task<Void, Never> { [weak self] in
            guard let self else { return }
            defer {
                if self.accountId == expectedAccount && self.generation == gen {
                    self.loadingTelegramPacks = false
                    self.packsLoadTask = nil
                }
            }
            do {
                async let packsTask = telegram.fetchStickerPacks()
                async let favedTask = telegram.fetchFavedStickers()
                let packs = try await packsTask
                let faved = try await favedTask
                guard !Task.isCancelled, self.accountId == expectedAccount && self.generation == gen, telegram.isConnected else { return }
                self.telegramPacks = packs
                self.telegramFaved = faved
                self.loadedTelegramPacks = true
                self.persistTelegramCatalog()
            } catch is CancellationError where Task.isCancelled {
                return
            } catch {
                guard !Task.isCancelled, self.accountId == expectedAccount && self.generation == gen, telegram.isConnected else { return }
                self.telegramPacksError = "Couldn’t load Telegram sticker packs right now."
            }
        }
        packsLoadTask = task
        await task.value
    }

    func loadTelegramPack(_ pack: TelegramMtProtoClient.TelegramStickerSetSummary, telegram: TelegramLiveService, force: Bool = false) async {
        guard telegram.isConnected, !accountId.isEmpty else { return }
        if let existing = packLoadTasks[pack.id] {
            await existing.value
            return
        }
        if !force && telegramPackDocs[pack.id] != nil { return }
        let expectedAccount = accountId
        let gen = generation
        loadingTelegramPackIds.insert(pack.id)
        telegramPackErrors.remove(pack.id)
        let task = Task<Void, Never> { [weak self] in
            guard let self else { return }
            defer {
                if self.accountId == expectedAccount && self.generation == gen {
                    self.loadingTelegramPackIds.remove(pack.id)
                    self.packLoadTasks.removeValue(forKey: pack.id)
                }
            }
            do {
                let docs = try await telegram.fetchStickerSet(setId: pack.id, accessHash: pack.accessHash)
                guard !Task.isCancelled, self.accountId == expectedAccount && self.generation == gen, telegram.isConnected else { return }
                self.telegramPackDocs[pack.id] = docs
                self.persistTelegramCatalog()
            } catch is CancellationError where Task.isCancelled {
                return
            } catch {
                guard !Task.isCancelled, self.accountId == expectedAccount && self.generation == gen, telegram.isConnected else { return }
                self.telegramPackErrors.insert(pack.id)
            }
        }
        packLoadTasks[pack.id] = task
        await task.value
    }

    /// Loads a small batch of Telegram sticker packs concurrently on the main actor, cancelling all children if cancelled.
    func loadTelegramPacksBatch(
        _ packs: [TelegramMtProtoClient.TelegramStickerSetSummary],
        telegram: TelegramLiveService
    ) async {
        let tasks = packs.map { pack in
            Task { @MainActor in
                await self.loadTelegramPack(pack, telegram: telegram)
            }
        }
        await withTaskCancellationHandler {
            for task in tasks {
                await task.value
            }
        } onCancel: {
            for task in tasks {
                task.cancel()
            }
        }
    }

    func telegramStickerThumb(_ doc: TelegramMtProtoClient.TelegramStickerDoc, telegram: TelegramLiveService) async -> Data? {
        let loc = doc.thumbLocation ?? (!doc.isAnimated && !doc.isVideo ? doc.fileLocation : nil)
        guard let loc else { return nil }
        return await fetchTelegramStickerBlob(
            cacheKey: "thumb:\(doc.id)",
            dcId: doc.dcId,
            location: loc,
            maxBytes: 2 * 1024 * 1024,
            telegram: telegram
        )
    }

    /// Loads a raster tab cover icon for a Telegram sticker pack (tries pack thumb, skipping gzipped `.tgs` bytes,
    /// then falls back to the first sticker's raster thumbnail). Cached in memory + disk under `pack:<packId>`.
    func telegramPackIcon(_ pack: TelegramMtProtoClient.TelegramStickerSetSummary, telegram: TelegramLiveService) async -> Data? {
        guard !accountId.isEmpty else { return nil }
        let expectedAccount = accountId
        let gen = generation
        let cacheKey = "pack:\(pack.id)"
        let nsKey = "\(expectedAccount):\(cacheKey)" as NSString
        if let hit = tgBlobCache.object(forKey: nsKey) { return hit as Data }
        if let disk = await Self.readDiskCache(accountId: expectedAccount, key: cacheKey) {
            guard accountId == expectedAccount && generation == gen else { return nil }
            tgBlobCache.setObject(disk as NSData, forKey: nsKey, cost: disk.count)
            return disk
        }

        if let loc = pack.thumbLocation, let dc = pack.thumbDcId,
           let bytes = await telegram.downloadStickerBytes(dcId: dc, location: loc, maxBytes: 1024 * 1024) {
            guard accountId == expectedAccount && generation == gen else { return nil }
            let isGzip = bytes.count >= 2 && bytes[bytes.startIndex] == 0x1f && bytes[bytes.index(after: bytes.startIndex)] == 0x8b
            if !isGzip {
                tgBlobCache.setObject(bytes as NSData, forKey: nsKey, cost: bytes.count)
                Self.writeDiskCache(accountId: expectedAccount, key: cacheKey, data: bytes)
                return bytes
            }
        }

        if telegramPackDocs[pack.id] == nil {
            await loadTelegramPack(pack, telegram: telegram)
        }
        guard accountId == expectedAccount && generation == gen,
              let first = telegramPackDocs[pack.id]?.first,
              let fallback = await telegramStickerThumb(first, telegram: telegram) else {
            return nil
        }
        guard accountId == expectedAccount && generation == gen else { return nil }
        tgBlobCache.setObject(fallback as NSData, forKey: nsKey, cost: fallback.count)
        Self.writeDiskCache(accountId: expectedAccount, key: cacheKey, data: fallback)
        return fallback
    }

    func telegramStickerFull(_ doc: TelegramMtProtoClient.TelegramStickerDoc, telegram: TelegramLiveService) async -> Data? {
        await fetchTelegramStickerBlob(
            cacheKey: "full:\(doc.id)",
            dcId: doc.dcId,
            location: doc.fileLocation,
            maxBytes: 6 * 1024 * 1024,
            telegram: telegram
        )
    }

    private func fetchTelegramStickerBlob(
        cacheKey: String,
        dcId: Int,
        location: TlObject,
        maxBytes: Int,
        telegram: TelegramLiveService
    ) async -> Data? {
        guard !accountId.isEmpty else { return nil }
        let expectedAccount = accountId
        let gen = generation
        let nsKey = "\(expectedAccount):\(cacheKey)" as NSString
        if let hit = tgBlobCache.object(forKey: nsKey) { return hit as Data }
        if let disk = await Self.readDiskCache(accountId: expectedAccount, key: cacheKey) {
            guard accountId == expectedAccount && generation == gen else { return nil }
            tgBlobCache.setObject(disk as NSData, forKey: nsKey, cost: disk.count)
            return disk
        }
        guard let data = await telegram.downloadStickerBytes(dcId: dcId, location: location, maxBytes: maxBytes),
              accountId == expectedAccount && generation == gen else {
            return nil
        }
        tgBlobCache.setObject(data as NSData, forKey: nsKey, cost: data.count)
        Self.writeDiskCache(accountId: expectedAccount, key: cacheKey, data: data)
        return data
    }

    /// Resolves a synced Telegram favorite (`sourceId == "tg:<docId>"` or `id == "tg:<docId>"`) against loaded Telegram faves / packs.
    func telegramDoc(forSaved item: Stickers.FavoriteSticker) -> TelegramMtProtoClient.TelegramStickerDoc? {
        let raw = (item.sourceId?.hasPrefix("tg:") == true ? item.sourceId : nil)
            ?? (item.id.hasPrefix("tg:") ? item.id : nil)
        guard let sid = raw, let docId = Int64(sid.dropFirst("tg:".count)) else { return nil }
        if let hit = telegramFaved.first(where: { $0.id == docId }) { return hit }
        for docs in telegramPackDocs.values {
            if let hit = docs.first(where: { $0.id == docId }) { return hit }
        }
        return nil
    }

    private func persistTelegramCatalog() {
        guard !accountId.isEmpty else { return }
        let dir = Self.diskCacheDir(for: accountId)
        let url = dir.appending(path: "catalog.json")
        let catalog = CachedTelegramCatalog(
            packs: telegramPacks,
            faved: telegramFaved,
            packDocs: telegramPackDocs
        )
        Task.detached(priority: .utility) {
            guard let data = try? JSONEncoder().encode(catalog) else { return }
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try? data.write(to: url, options: .atomic)
        }
    }

    private static func readCatalogDiskCache(accountId: String) async -> CachedTelegramCatalog? {
        let url = diskCacheDir(for: accountId).appending(path: "catalog.json")
        return await Task.detached(priority: .utility) {
            guard let data = try? Data(contentsOf: url) else { return nil }
            return try? JSONDecoder().decode(CachedTelegramCatalog.self, from: data)
        }.value
    }

    private static func diskCacheDir(for accountId: String) -> URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let safeAccount = accountId.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "..", with: "_")
        return base.appending(path: "tg-stickers", directoryHint: .isDirectory)
            .appending(path: safeAccount, directoryHint: .isDirectory)
    }

    private static func diskCacheURL(accountId: String, key: String) -> URL {
        diskCacheDir(for: accountId).appending(path: key.replacingOccurrences(of: ":", with: "_"))
    }

    private static func readDiskCache(accountId: String, key: String) async -> Data? {
        let url = diskCacheURL(accountId: accountId, key: key)
        return await Task.detached(priority: .utility) { try? Data(contentsOf: url) }.value
    }

    private static func writeDiskCache(accountId: String, key: String, data: Data) {
        let dir = diskCacheDir(for: accountId)
        let url = diskCacheURL(accountId: accountId, key: key)
        Task.detached(priority: .utility) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try? data.write(to: url, options: .atomic)
        }
    }
}
