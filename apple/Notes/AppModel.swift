import Foundation
import NotesKit
import Observation
#if os(iOS)
import UIKit
#endif

/// Everything the app's screens read: the account, its vaults and cards, and sync. As the web app's `CardsContext`.
@MainActor
@Observable
final class AppModel {
    @MainActor static weak var sharedCaptureModel: AppModel?

    enum Phase { case loading, signedOut, signedIn }

    private(set) var phase: Phase = .loading
    private(set) var account: Account? {
        didSet {
            cachedAPI = nil
            loadVaultSeen()
            loadFeedReadState()
            loadFeaturesCache()
            if oldValue?.id != account?.id {
                FeedSignalsStore.shared.setAccount(account?.id ?? "")
                FeedAutoSummarizeStore.shared.clear(accountId: oldValue?.id)
                FeedInteractionsStore.shared.clear(accountId: oldValue?.id)
                if let leavingId = oldValue?.id {
                    FeedDigestCacheStore.shared.clear(accountId: leavingId)
                    FeedPassStore.shared.clear(accountId: leavingId)
                } else {
                    FeedDigestCacheStore.shared.clearMemory()
                    FeedPassStore.shared.clearMemory()
                }
                Task {
                    await PttCommentThumbLoader.shared.clearCache()
                    await ShortMediaCache.shared.clear()
                }
            }
            stickers.load(accountId: account?.id ?? "")
            people.load(accountId: account?.id ?? "", model: self)
            telegram.load(accountId: account?.id ?? "", model: self)
            notionAutoSync.load(accountId: account?.id ?? "", model: self)
            calendarAutoSync.load(accountId: account?.id ?? "", model: self)
            driveAutoBackup.load(accountId: account?.id ?? "", model: self)
        }
    }
    /// Per-space read state (`at` timestamp + optional manual `unread` flag), synced privately across devices via `Drafts` (`kind: "seen"`).
    private(set) var vaultSeen: [String: SeenEntry] = [:]

    private static func vaultSeenKey(for accountId: String) -> String { AppBuild.kept("vaultSeen:\(accountId)") }

    private func loadVaultSeen() {
        guard let id = account?.id else { vaultSeen = [:]; return }
        let key = Self.vaultSeenKey(for: id)
        if let data = UserDefaults.standard.data(forKey: key),
           let decoded = try? JSONDecoder().decode([String: SeenEntry].self, from: data) {
            vaultSeen = decoded
        } else if let legacy = UserDefaults.standard.dictionary(forKey: key) as? [String: NSNumber] {
            // Migrate legacy `[vaultId: Int64]` storage seamlessly.
            vaultSeen = legacy.mapValues { SeenEntry(at: $0.int64Value) }
        } else {
            vaultSeen = [:]
        }
    }

    private func persistVaultSeen() {
        guard let id = account?.id else { return }
        if let data = try? JSONEncoder().encode(vaultSeen) {
            UserDefaults.standard.set(data, forKey: Self.vaultSeenKey(for: id))
        }
    }

    /// Hydrates any synced `seen` drafts already stored locally for this account.
    private func hydrateSeenFromDrafts() {
        guard account != nil else { return }
        var changed = false
        for (vaultId, val) in Drafts.shared.list("seen") {
            guard let remote = SeenEntry(val),
                  let merged = VaultSeen.mergeRemote(local: vaultSeen[vaultId], remote: remote) else { continue }
            vaultSeen[vaultId] = merged
            changed = true
        }
        if changed { persistVaultSeen() }
    }

    /// Merges a `seen` draft received from another device.
    private func applyRemoteSeen(vaultId: String, raw: JSONValue?) {
        guard account != nil,
              let remote = SeenEntry(raw),
              let merged = VaultSeen.mergeRemote(local: vaultSeen[vaultId], remote: remote) else { return }
        vaultSeen[vaultId] = merged
        persistVaultSeen()
    }

    func isVaultManuallyUnread(_ vaultId: String) -> Bool { vaultSeen[vaultId]?.isUnread == true }

    func markVaultSeen(_ vaultId: String, at: Int64, feedAt: Int64 = 0) {
        guard account != nil, let next = VaultSeen.markSeen(local: vaultSeen[vaultId], at: at, feedAt: feedAt) else { return }
        vaultSeen[vaultId] = next
        persistVaultSeen()
        Drafts.shared.set("seen", vaultId, next.json)
    }

    /// Marks all a space holds as seen, by hand or by clicking it again while it's open, which is a visit too.
    func markAllSeen(_ vaultId: String, at: Int64? = nil) {
        let newest = newest(in: vaultId)
        markVaultSeen(vaultId, at: at ?? newest.at, feedAt: newest.feedAt)
    }

    func newest(in vaultId: String) -> Newest {
        VaultSeen.newest(in: vaultId, index: index, sharedInto: sharedInto, encrypted: vault(vaultId)?.isEncrypted == true)
    }

    /// When a space already open was clicked again.
    @ObservationIgnored private var lastRevisit: (vaultId: String, at: Int64) = ("", 0)

    func revisit(_ vaultId: String) {
        guard !lockedVaults.contains(vaultId) else { return }
        lastRevisit = (vaultId, Repository.milliseconds())
        markAllSeen(vaultId)
    }

    /// What the server is told so its briefings, answers and summaries may use them (`Vault.unlockedPrivateFeeds`).
    var unlockedPrivateFeeds: [String] { Vault.unlockedPrivateFeeds(vaults, locked: lockedVaults) }

    func revisitedAt(_ vaultId: String) -> Int64 { lastRevisit.vaultId == vaultId ? lastRevisit.at : 0 }

    func markVaultUnread(_ vaultId: String) {
        guard account != nil, let next = VaultSeen.markUnread(local: vaultSeen[vaultId]) else { return }
        vaultSeen[vaultId] = next
        persistVaultSeen()
        Drafts.shared.set("seen", vaultId, next.json)
    }

    private func forgetVaultSeen(accountId: String) {
        UserDefaults.standard.removeObject(forKey: Self.vaultSeenKey(for: accountId))
        if account?.id == accountId { vaultSeen = [:] }
    }

    // MARK: - Per-Account Feed Read State

    private(set) var feedReadTracker = FeedReadTracker() {
        didSet { feedReadRevision &+= 1 }
    }
    private(set) var feedReadRevision: UInt64 = 0

    /// What's read or marked unread here and still to be sent to the account's other devices.
    @ObservationIgnored private var feedReadOutbox = FeedReadOutbox()
    @ObservationIgnored private var feedReadSend: Task<Void, Never>?
    @ObservationIgnored private var feedReadSync: Task<Bool, Never>?
    @ObservationIgnored private var feedReadSyncAgain = false
    /// Posts last read, or marked unread, on another device, for a feed that's open to let them go from Unread.
    private(set) var remoteFeedReads = RemoteFeedReads()
    struct RemoteFeedReads: Equatable {
        var version = 0
        var read: Set<String> = []
        var unread: Set<String> = []
    }
    /// When the app was opened or last come back to.
    @ObservationIgnored private(set) var activeSince = Repository.milliseconds()

    private static func feedReadStateKey(for accountId: String) -> String { AppBuild.kept("feedReadTimes:\(accountId)") }
    private static func feedReadOutboxKey(for accountId: String) -> String { AppBuild.kept("feedReadOutbox:\(accountId)") }

    private func loadFeedReadState() {
        feedReadSend?.cancel()
        feedReadSend = nil
        feedReadOutbox = FeedReadOutbox()
        guard let id = account?.id else { feedReadTracker = FeedReadTracker(); return }
        if let data = UserDefaults.standard.data(forKey: Self.feedReadOutboxKey(for: id)),
           let decoded = try? JSONDecoder().decode(FeedReadOutbox.self, from: data) {
            feedReadOutbox = decoded
        }
        let key = Self.feedReadStateKey(for: id)
        if let data = UserDefaults.standard.data(forKey: key),
           let decoded = try? JSONDecoder().decode([String: Int64].self, from: data) {
            feedReadTracker = FeedReadTracker(times: decoded)
        } else {
            feedReadTracker = FeedReadTracker()
        }
    }

    private func persistFeedReadState() {
        guard let id = account?.id else { return }
        if let data = try? JSONEncoder().encode(feedReadTracker.times) {
            UserDefaults.standard.set(data, forKey: Self.feedReadStateKey(for: id))
        }
    }

    private func persistFeedReadOutbox() {
        guard let id = account?.id, let data = try? JSONEncoder().encode(feedReadOutbox) else { return }
        UserDefaults.standard.set(data, forKey: Self.feedReadOutboxKey(for: id))
    }

    func isFeedCardRead(_ cardId: String) -> Bool {
        feedReadTracker.isRead(cardId)
    }

    func feedCardReadAt(_ cardId: String) -> Int64? {
        feedReadTracker.readAt(cardId)
    }

    func markFeedCardRead(_ cardId: String) {
        guard account != nil, let change = feedReadTracker.markRead(cardId, nowMs: Repository.milliseconds()) else { return }
        persistFeedReadState()
        queueFeedRead(change)
    }

    func markFeedCardUnread(_ cardId: String) {
        guard account != nil, let change = feedReadTracker.markUnread(cardId, nowMs: Repository.milliseconds()) else { return }
        persistFeedReadState()
        queueFeedRead(change)
    }

    /// Kept until the server has it, and sent a moment after the last change.
    private func queueFeedRead(_ change: FeedReadChange) {
        feedReadOutbox.queue(change)
        persistFeedReadOutbox()
        feedReadSend?.cancel()
        feedReadSend = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            // Its own task: the next change cancels this one, which shouldn't stop what's already being sent.
            Task { await self?.syncFeedReads() }
        }
    }

    /// Sends what's waiting, then takes in what other devices read. Asked while it runs, it runs once more after. Says if
    /// it worked.
    @discardableResult
    func syncFeedReads() async -> Bool {
        if let running = feedReadSync {
            feedReadSyncAgain = true
            return await running.value
        }
        let task = Task { [weak self] in
            var worked = false
            repeat {
                guard let self else { return false }
                self.feedReadSyncAgain = false
                worked = await self.syncFeedReadsOnce()
            } while self?.feedReadSyncAgain == true
            self?.feedReadSync = nil
            return worked
        }
        feedReadSync = task
        return await task.value
    }

    private func syncFeedReadsOnce() async -> Bool {
        guard let id = account?.id else { return true }
        let sessionApi = api
        // The account can change while a request is on its way.
        let generation = accountGeneration
        func current() -> Bool { accountGeneration == generation && account?.id == id }
        feedReadOutbox.startIfNeeded(times: feedReadTracker.times, nowMs: Repository.milliseconds())
        let waiting = feedReadOutbox.waiting
        do {
            for start in stride(from: 0, to: waiting.count, by: FeedReadOutbox.batchSize) {
                let batch = Array(waiting[start..<min(start + FeedReadOutbox.batchSize, waiting.count)])
                try await sessionApi.sendFeedReads(batch, nowMs: Repository.milliseconds())
                guard current() else { return false }
                feedReadOutbox.sent(batch)
                persistFeedReadOutbox()
            }
            let answer = try await sessionApi.feedReads(since: feedReadOutbox.since)
            guard current() else { return false }
            var tracker = feedReadTracker
            let change = tracker.applyRemote(answer.reads, pending: feedReadOutbox.pendingIds)
            if tracker != feedReadTracker {
                feedReadTracker = tracker
                persistFeedReadState()
            }
            if !change.read.isEmpty || !change.unread.isEmpty {
                remoteFeedReads = RemoteFeedReads(version: remoteFeedReads.version + 1, read: change.read, unread: change.unread)
            }
            feedReadOutbox.received(at: answer.at)
            persistFeedReadOutbox()
            return true
        } catch {
            return false
        }
    }

    private func forgetFeedReadState(accountId: String) {
        UserDefaults.standard.removeObject(forKey: Self.feedReadStateKey(for: accountId))
        UserDefaults.standard.removeObject(forKey: Self.feedReadOutboxKey(for: accountId))
        if account?.id == accountId {
            feedReadTracker = FeedReadTracker()
            feedReadOutbox = FeedReadOutbox()
        }
    }

    /// Saves a copy of a feed post into another writable non-feed space.
    func saveFeedCardToSpace(_ card: Card, targetVaultId: String) async {
        guard let target = vault(targetVaultId), isWriteOrImportTarget(target, lockedVaults: lockedVaults) else {
            say("Cannot save to that space.")
            return
        }
        let tagNames = card.tags.compactMap { index.byId[$0]?.title.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let entry = Entry(kind: card.type == .todo ? .todo : .note, title: card.title, content: card.content, tags: tagNames)
        let res = await save([entry], SaveOptions(vaultId: targetVaultId))
        switch res {
        case .saved:
            say("Saved to \(target.name)")
        case .unlock:
            say("Unlock \(target.name) first.")
        default:
            say("Could not save to \(target.name)")
        }
    }

    // MARK: - Feature Flags

    /// Resolved developer + user feature flags for the active account, cached per account for offline startup.
    private(set) var features = FeatureFlags.defaultState()
    @ObservationIgnored private var featuresVersion = 0

    private static func featuresKey(for accountId: String) -> String { AppBuild.kept("features:\(accountId)") }

    private func loadFeaturesCache() {
        featuresVersion += 1
        featuresAskedAt = nil
        guard let id = account?.id else { features = FeatureFlags.defaultState(); return }
        if let data = UserDefaults.standard.data(forKey: Self.featuresKey(for: id)),
           let decoded = try? JSONDecoder().decode(UserFeaturesState.self, from: data) {
            features = decoded
        } else {
            features = FeatureFlags.defaultState()
        }
    }

    private func saveFeaturesCache(_ state: UserFeaturesState, for accountId: String) {
        if let data = try? JSONEncoder().encode(state) {
            UserDefaults.standard.set(data, forKey: Self.featuresKey(for: accountId))
        }
    }

    private func forgetFeaturesCache(accountId: String) {
        UserDefaults.standard.removeObject(forKey: Self.featuresKey(for: accountId))
        if account?.id == accountId {
            featuresVersion += 1
            features = FeatureFlags.defaultState()
        }
    }

    func isFeatureEnabled(_ key: String) -> Bool { features.isEnabled(key) }

    @ObservationIgnored private var featuresAskedAt: Date?

    /// Whether a feature is on, asking the server again when its last answer is over five minutes old: for what can't be
    /// taken back, such as writing to Telegram, so switching it off in /admin stops apps already open within minutes.
    /// Offline, the last answer holds.
    func stillAllowed(_ key: String) async -> Bool {
        if let accId = account?.id, featuresAskedAt.map({ Date().timeIntervalSince($0) > 5 * 60 }) ?? true {
            featuresAskedAt = Date()
            let version = featuresVersion
            if let remote = try? await api.features(), account?.id == accId, featuresVersion == version {
                features = remote
                saveFeaturesCache(remote, for: accId)
            }
        }
        return isFeatureEnabled(key)
    }

    func updateFeatures(overrides: [String: Bool]? = nil, goals: [String]? = nil) {
        guard let accId = account?.id else { return }
        let prev = features
        featuresVersion += 1
        let reqVersion = featuresVersion
        let optimistic = FeatureFlags.applyOptimistic(current: prev, overridesPatch: overrides, goalsPatch: goals)
        features = optimistic
        saveFeaturesCache(optimistic, for: accId)
        let sessionApi = api
        Task {
            do {
                let saved = try await sessionApi.updateFeatures(overrides: optimistic.overrides, goals: optimistic.goals)
                if self.account?.id == accId && self.featuresVersion == reqVersion {
                    self.features = saved
                    self.saveFeaturesCache(saved, for: accId)
                }
            } catch {
                if self.account?.id == accId && self.featuresVersion == reqVersion {
                    self.features = prev
                    self.saveFeaturesCache(prev, for: accId)
                    self.say("Couldn’t save feature settings. Check your connection.")
                }
            }
        }
    }

    /// What the sidebar's unread counts were worked out from: they're worked out again only when it changes.
    private struct SidebarKey: Equatable {
        let index: Int, sharedInto: SharedInto, seen: [String: SeenEntry], locked: Set<String>, vaults: [Vault], feedReadRev: UInt64
    }
    private struct PreviewsKey: Equatable {
        let index: Int, sharedInto: SharedInto, locked: Set<String>, vaults: [Vault], accountId: String, translationRev: Int, feedReadRev: UInt64, topFeedRev: UInt64
    }
    @ObservationIgnored private var unreadMemo: (key: SidebarKey, counts: [String: Int])?
    @ObservationIgnored private var previewsMemo: (key: PreviewsKey, previews: [String: VaultPreview], othersCount: [String: Int])?
    private var sidebarKey: SidebarKey {
        // `index` is read so a view asking redraws when it changes; its version is what's compared.
        _ = index
        return SidebarKey(index: indexVersion, sharedInto: sharedInto, seen: vaultSeen, locked: lockedVaults, vaults: vaults, feedReadRev: feedReadRevision)
    }
    private var previewsKey: PreviewsKey {
        // `index` is read so a view asking redraws when it changes; its version is what's compared.
        _ = index
        return PreviewsKey(
            index: indexVersion,
            sharedInto: sharedInto,
            locked: lockedVaults,
            vaults: vaults,
            accountId: accountId,
            translationRev: Translations.shared.revision,
            feedReadRev: feedReadRevision,
            topFeedRev: FeedInteractionsStore.shared.topPostRevision
        )
    }

    /// How many entries other members wrote in each shared or visited Telegram chat space since it was last seen, and
    /// how many feed posts reached each feed since it was last visited, plus any unlocked space manually marked as unread (showing at least 1).
    func unreadCounts() -> [String: Int] {
        let key = sidebarKey
        if let memo = unreadMemo, memo.key == key { return memo.counts }
        let counts = VaultSeen.unreadCounts(
            index: index,
            sharedInto: sharedInto,
            vaults: vaults,
            locked: key.locked,
            accountId: accountId,
            seen: key.seen,
            isRead: feedReadTracker.isRead
        )
        unreadMemo = (key, counts)
        return counts
    }

    func unreadCount(for vault: Vault) -> Int { unreadCounts()[vault.id] ?? 0 }
    private(set) var vaults: [Vault] = []
    private(set) var shared: [SharedCard] = []
    /// Every card on the device, sealed ones too: `index` keeps locked ones out of every list.
    private(set) var cards: [Card] = [] {
        didSet { cardsVersion += 1 }
    }
    /// Goes up each time `cards` changes: a cheap thing for a view to watch instead of every card.
    private(set) var cardsVersion = 0
    /// Derived from the cards, with locked vaults' cards left out.
    private(set) var index = CardIndex() {
        didSet { indexVersion += 1 }
    }
    @ObservationIgnored private var feedPlatformsMemo: (version: Int, byVault: [String: Set<String>])?
    /// The sites a space's feed posts come from, gone through once after each change: the feed asks for every post it shows.
    func feedPlatforms(in vaultId: String) -> Set<String> {
        let live = index.live
        if let memo = feedPlatformsMemo, memo.version == indexVersion { return memo.byVault[vaultId] ?? [] }
        var byVault: [String: Set<String>] = [:]
        for card in live where !card.deleted && !card.archived && !card.template {
            guard let site = card.feed?.platform.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !site.isEmpty else { continue }
            byVault[card.vaultId, default: []].insert(site)
        }
        feedPlatformsMemo = (indexVersion, byVault)
        return byVault[vaultId] ?? []
    }
    /// The cards have been read once: until then the journal is empty because it hasn't been read, not because it is.
    private(set) var loaded = false
    /// Search over `index`, built off the main actor when first asked for after `index` changes so searching thousands
    /// of cards never stalls the UI.
    private(set) var readySearch: CardSearch? {
        didSet { searchVersion += 1 }
    }
    @ObservationIgnored private(set) var searchVersion = 0
    @ObservationIgnored private var lastSearch: (query: String, version: Int, hits: [CardSearch.Hit])?
    @ObservationIgnored private(set) var indexVersion = 0
    @ObservationIgnored private var searchedVersion = -1
    @ObservationIgnored private var searchTask: Task<Void, Never>?

    func textSearchHits(_ query: String, includeSensitive: Bool = false) -> [CardSearch.Hit] {
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
        if searchedVersion != indexVersion {
            let target = indexVersion
            let snapshot = index
            searchedVersion = target
            searchTask?.cancel()
            searchTask = Task.detached(priority: .userInitiated) { [weak self] in
                let built = CardSearch(snapshot)
                guard !Task.isCancelled else { return }
                await MainActor.run {
                    guard let self, self.indexVersion == target else { return }
                    self.readySearch = built
                }
            }
        }
        guard let ready = readySearch else { return [] }
        let hits: [CardSearch.Hit]
        // A page asks again each time it's drawn, with the same words.
        if let last = lastSearch, last.query == query, last.version == searchVersion {
            hits = last.hits
        } else {
            let computed = ready.search(query, includeSensitive: true)
            lastSearch = (query, searchVersion, computed)
            hits = computed
        }
        guard !includeSensitive else { return hits }
        return hits.filter { hit in
            hit.card.type == .tag || !FeedDigest.isFeedCardSensitive(hit.card.feed, settings: self.vault(hit.card.vaultId)?.chat?.feed)
        }
    }

    /// What AI read in photos, to search: made off the main actor, as `readySearch`, when asked for after either changes.
    private(set) var readyPhotoText: PhotoTextSearch? {
        didSet { photoTextVersion += 1 }
    }
    @ObservationIgnored private(set) var photoTextVersion = 0
    @ObservationIgnored private var photoTextFor = (index: -1, vision: -1)
    @ObservationIgnored private var photoTextTask: Task<Void, Never>?
    @ObservationIgnored private var photoWords: (vision: Int, words: PhotoWords)?
    @ObservationIgnored private var lastPhotoText: (query: String, version: Int, ids: Set<String>)?

    /// The photos with every word of `query` in what AI read in them.
    func photoTextMatches(_ query: String) -> Set<String> {
        let vision = photoVision
        let snapshot = index
        guard !vision.isEmpty, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
        let target = (index: indexVersion, vision: visionVersion)
        if photoTextFor != target {
            photoTextFor = target
            let words = photoWords.flatMap { $0.vision == target.vision ? $0.words : nil }
            photoTextTask?.cancel()
            photoTextTask = Task.detached(priority: .userInitiated) { [weak self] in
                let words = words ?? PhotoWords(vision)
                guard !Task.isCancelled else { return }
                let built = PhotoTextSearch(snapshot, vision: vision, words: words)
                await MainActor.run {
                    guard let self, self.photoTextFor == target else { return }
                    self.photoWords = (target.vision, words)
                    self.readyPhotoText = built
                }
            }
        }
        guard let ready = readyPhotoText else { return [] }
        if let last = lastPhotoText, last.query == query, last.version == photoTextVersion { return last.ids }
        let ids = ready.words.matching(query)
        lastPhotoText = (query, photoTextVersion, ids)
        return ids
    }

    private func forgetPhotoText() {
        photoTextTask?.cancel()
        photoTextFor = (-1, -1)
        photoWords = nil
        lastPhotoText = nil
        readyPhotoText = nil
    }

    func searchHits(_ query: String, includeSensitive: Bool = false) -> [CardSearch.Hit] {
        if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let now = Date().timeIntervalSince1970
            if now - lastSearchTrackedAt >= 5 {
                lastSearchTrackedAt = now
                trackEvent("search_used")
            }
        }
        let nowMs = Repository.milliseconds()
        let isAllowed: (Card) -> Bool = { c in
            guard !c.viewOnce, !c.isExpired(chat: self.vault(c.vaultId)?.chat, now: nowMs) else { return false }
            if !includeSensitive && c.type != .tag,
               FeedDigest.isFeedCardSensitive(c.feed, settings: self.vault(c.vaultId)?.chat?.feed) {
                return false
            }
            return true
        }
        let base = textSearchHits(query, includeSensitive: includeSensitive).filter { isAllowed($0.card) }
        let photos = photoTextMatches(query)
        let peopleHits = peopleSearchHits(query).filter { isAllowed($0.card) }
        guard !photos.isEmpty || !peopleHits.isEmpty else { return base }
        var out = base
        var seen = Set(base.map(\.card.id))
        if !photos.isEmpty, let ready = readyPhotoText {
            out += ready.holders.compactMap { holder in
                guard isAllowed(holder.card) else { return nil }
                guard !seen.contains(holder.card.id), let row = holder.photos.first(where: photos.contains).flatMap({ photoVision[$0] }) else { return nil }
                seen.insert(holder.card.id)
                return CardSearch.Hit(card: holder.card, snippet: PhotoVision.snippet(row))
            }
        }
        for hit in peopleHits where !seen.contains(hit.card.id) {
            seen.insert(hit.card.id)
            out.append(hit)
        }
        return out
    }

    private struct PeopleSearchKey: Equatable {
        let query: String
        let peopleVersion: Int
        let unlocked: Set<String>
        let indexVersion: Int
        let photoCardVersion: Int
    }
    @ObservationIgnored private var lastPeopleSearch: (key: PeopleSearchKey, hits: [CardSearch.Hit])?

    /// Photo ID -> first live entry card ID holding it, built off the main actor when first needed after `index` changes.
    private var readyPhotoCardIndex: [String: String]? {
        didSet { photoCardIndexVersion += 1 }
    }
    @ObservationIgnored private var photoCardIndexVersion = 0
    @ObservationIgnored private var photoCardIndexFor = -1
    @ObservationIgnored private var photoCardIndexTask: Task<Void, Never>?

    private func forgetPhotoCardIndex() {
        photoCardIndexTask?.cancel()
        photoCardIndexFor = -1
        readyPhotoCardIndex = nil
        lastPeopleSearch = nil
    }

    private func peopleSearchHits(_ query: String) -> [CardSearch.Hit] {
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
        // Read tracked properties before returning from cache so views redraw when any input or the async map changes.
        let pVersion = people.version
        _ = index
        _ = readyPhotoCardIndex
        let unlocked = readableVaultIds
        let key = PeopleSearchKey(
            query: query,
            peopleVersion: pVersion,
            unlocked: unlocked,
            indexVersion: indexVersion,
            photoCardVersion: photoCardIndexVersion
        )
        if let last = lastPeopleSearch, last.key == key { return last.hits }
        let matchedPeople = PhotoPeople.matchingPeople(people.data, allowedVaults: unlocked, query: query)
        var hits: [CardSearch.Hit] = []
        if !matchedPeople.isEmpty {
            let photoToCard = photoIdToCardIndex()
            var seenCards = Set<String>()
            for p in matchedPeople {
                for pid in p.photoIds {
                    guard let cardId = photoToCard[pid],
                          let card = index.byId[cardId],
                          !card.deleted, !card.isBlank, card.isEntry,
                          seenCards.insert(card.id).inserted else { continue }
                    hits.append(CardSearch.Hit(card: card, snippet: "Person: \(p.name)"))
                }
            }
        }
        lastPeopleSearch = (key, hits)
        return hits
    }

    private func photoIdToCardIndex() -> [String: String] {
        let snapshot = index
        let target = indexVersion
        if photoCardIndexFor != target {
            photoCardIndexFor = target
            photoCardIndexTask?.cancel()
            photoCardIndexTask = Task.detached(priority: .userInitiated) { [weak self] in
                var map: [String: String] = [:]
                for card in snapshot.live where card.isEntry {
                    if Task.isCancelled { return }
                    for pid in Doc.photoIds(card.content) where map[pid] == nil {
                        map[pid] = card.id
                    }
                    for page in card.morePages {
                        for pid in Doc.photoIds(page) where map[pid] == nil {
                            map[pid] = card.id
                        }
                    }
                }
                guard !Task.isCancelled else { return }
                let built = map
                await MainActor.run {
                    guard let self, self.photoCardIndexFor == target else { return }
                    self.readyPhotoCardIndex = built
                }
            }
        }
        return readyPhotoCardIndex ?? [:]
    }
    /// The vaults each card is shared into besides its own.
    private(set) var sharedInto: SharedInto = [:] {
        didSet { sharedIntoVersion += 1 }
    }
    @ObservationIgnored private var sharedIntoVersion = 0
    /// Open comments on each card.
    private(set) var commentCounts: [String: Int] = [:]
    /// Custom chat folders grouping vaults, synced offline-first.
    private(set) var chatFolders: [ChatFolder] = []
    /// Account-wide default notification mode for shared spaces, synced from `/shared`.
    private(set) var notifyDefault: NotifyMode = .all
    /// Decoded private photo/video locations (`photo_places`), keyed by photo/video ID.
    private(set) var photoPlaces: [String: KnownPhotoPlace] = [:]
    /// What was taken out of each of this account's photos' and videos' files before they were sealed, by attachment ID.
    private(set) var placePatches: [String: PlacePatch] = [:]
    @ObservationIgnored private var rawPhotoPlaces: [PhotoPlaceRow] = []
    /// The places read now, each as it was read: one that hasn't changed isn't opened again. A locked space's aren't kept.
    @ObservationIgnored private var placeRecords: [String: (data: String, record: PlaceRecord)] = [:]

    /// Workers AI recognized summary/labels/OCR/embedding for non-encrypted photos (`photo_vision`), keyed by photo/video ID.
    private(set) var photoVision: [String: PhotoVisionRow] = [:] {
        didSet { visionVersion += 1 }
    }
    @ObservationIgnored private var visionVersion = 0
    @ObservationIgnored private var photoVisionVectors: [String: [Int8]] = [:]
    /// What photos taken moments apart look like, for stacking a shot retaken.
    let looks = PhotoLooks()
    /// On-device face clustering via Apple Vision.
    let people = PhotoPeopleService()
    /// Live Telegram MTProto sync, media downloads, and write-back.
    let telegram = TelegramLiveService()
    let notionAutoSync = NotionAutoSyncService()
    let calendarAutoSync = CalendarAutoSyncService()
    let driveAutoBackup = DriveAutoBackupService()
    /// Live presence, read receipts, typing indicators, and chat privacy settings for shared spaces.
    let presence = PresenceService()
    /// Synced favorite stickers, custom sticker collections, search labels, and Telegram sticker scope.
    let stickers = StickerStore()
    /// Voice, video, and group calls over native WebRTC mesh + Cloudflare Workers SSE signaling.
    let calls = CallController()
    let entryReminders = EntryRemindersState()
    @ObservationIgnored private var visionQueryCache: [String: [Int8]?] = [:]
    @ObservationIgnored private var visionStopRequested = false
    @ObservationIgnored private var inFlightStickerBackups: Set<String> = []

    struct VisionScanProgress: Equatable {
        var running = false
        var done = 0
        var total = 0
        var limited = false
        var unavailable = false
    }
    private(set) var visionProgress = VisionScanProgress()

    private struct PendingPhotoPlace: Codable, Hashable {
        var photoId: String
        var vaultId: String
        var data: String?
        var deleted: Bool
    }

    var folderTabs: [FolderTab] { FolderTab.tabs(shownVaults, chatFolders) }

    func saveChatFolders(_ folders: [ChatFolder]) {
        Task {
            do {
                _ = try await repo.setChatFoldersLocal(folders)
                sync?.schedule(after: 0)
            } catch {
                say("Couldn't save folders.")
            }
        }
    }

    /**
     * Clears a deleted space from this device, once the server has deleted it (or it was never there): its cards, files,
     * device unlock, key, people, folder places and Telegram link, then leaves its pages. Throws, having done nothing
     * else, when its cards can't be removed and it was never on the server; returns false when they couldn't be but the
     * server's delete stands, so the rest is still done and sync puts it right.
     */
    func onVaultDeleted(_ vault: Vault, onServer: Bool) async throws -> Bool {
        var deletedLocally = true
        do {
            try await repo.deleteVaultLocal(vault.id)
        } catch {
            if !onServer { throw error }
            deletedLocally = false
        }
        Attachments.shared.forget(vault: vault.id, account: accountId, model: self)
        DeviceUnlock.turnOff(accountId, vault.id)
        repo.keyring.forget(vault.id)
        await repo.purgeDecryptedCache(for: [vault.id])
        people.forgetVault(vault.id)
        let prunedFolders = chatFolders.map { f in
            ChatFolder(id: f.id, name: f.name, vaultIds: f.vaultIds.filter { $0 != vault.id })
        }.filter { !$0.vaultIds.isEmpty }
        if prunedFolders != chatFolders {
            _ = try? await repo.setChatFoldersLocal(prunedFolders)
            sync?.schedule(after: 0)
        }
        telegram.unlinkVault(vault.id)
        entryReminders.pruneVault(vault.id, model: self)
        await caughtUp()
        if self.vault(vault.id) != nil { await refresh() }
        pruneDeletedVaultInWindows(vault.id)
        return deletedLocally
    }

    /// The Telegram chat linked to `vaultId`, unless it has since been unlinked.
    func activeTelegramLink(forVault vaultId: String) -> TelegramLinkedChat? {
        guard let link = telegram.linkedChat(forVault: vaultId) else { return nil }
        return link.unlinked ? nil : link
    }

    func isTelegramSpace(_ vaultId: String?) -> Bool {
        guard let id = vaultId ?? quickNotesVault?.id, !id.isEmpty else { return false }
        return activeTelegramLink(forVault: id) != nil || vault(id)?.chat?.telegram != nil
    }

    /// Updates this account's default notification mode on the server and locally, propagating network errors.
    func applyNotifyDefault(_ mode: NotifyMode) async throws {
        try await api.updateNotifyDefault(mode)
        notifyDefault = mode
        try? await repo.putNotifyDefault(mode)
    }

    /// Updates this account's default notification mode for shared spaces, optimistically locally and on the server.
    func setNotifyDefault(_ mode: NotifyMode) async {
        let was = notifyDefault
        notifyDefault = mode
        try? await repo.putNotifyDefault(mode)
        do {
            try await api.updateNotifyDefault(mode)
        } catch {
            notifyDefault = was
            try? await repo.putNotifyDefault(was)
            say("Connect to the internet to change the default.")
        }
    }

    struct VaultPreview {
        let lastAt: Int64
        let preview: String
        let timeLabel: String
    }

    /// Each space's last message and its time, worked out again only when the cards or spaces change.
    func vaultPreviews() -> [String: VaultPreview] {
        memoizedPreviews().previews
    }

    /// Distinct non-self authors who have written entries in `vaultId`, reusing the cached vault previews pass.
    func otherAuthorsCount(in vaultId: String) -> Int {
        memoizedPreviews().othersCount[vaultId] ?? 0
    }

    /// The previews pass, kept until the cards or spaces change.
    private func memoizedPreviews() -> (previews: [String: VaultPreview], othersCount: [String: Int]) {
        let key = previewsKey
        if let memo = previewsMemo, memo.key == key { return (memo.previews, memo.othersCount) }
        let computed = computeVaultPreviews()
        previewsMemo = (key, computed.previews, computed.othersCount)
        return computed
    }

    private func computeVaultPreviews() -> (previews: [String: VaultPreview], othersCount: [String: Int]) {
        // The newest entry in each vault, its own or shared into it, plus distinct non-self authors per vault
        // and Feed Space candidate cards for top-ranked non-sensitive unread preview selection.
        var latestByVault: [String: Card] = [:]
        var latestNonSensitiveByVault: [String: Card] = [:]
        var feedCardsByVault: [String: [Card]] = [:]
        var othersByVault: [String: Set<String>] = [:]
        let vaultById = Dictionary(uniqueKeysWithValues: vaults.map { ($0.id, $0) })
        let feedVaultIds = Set(vaults.filter(\.isFeedSpace).map(\.id))
        let nowCheck = Int64(Date().timeIntervalSince1970 * 1000)
        for card in index.live where card.isEntry && !card.archived && !card.template {
            if card.isExpired(chat: vaultById[card.vaultId]?.chat, now: nowCheck) { continue }
            let vids = [card.vaultId] + (sharedInto[card.id] ?? [])
            for vid in vids {
                if card.isExpired(chat: vaultById[vid]?.chat, now: nowCheck) { continue }
                if let aid = card.author?.id, !aid.isEmpty, aid != accountId {
                    othersByVault[vid, default: []].insert(aid)
                }
                if card.createdAt > (latestByVault[vid]?.createdAt ?? .min) {
                    latestByVault[vid] = card
                }
                let cardSensitive = FeedDigest.isFeedCardSensitive(card.feed, settings: vaultById[card.vaultId]?.chat?.feed)
                    || FeedDigest.isFeedCardSensitive(card.feed, settings: vaultById[vid]?.chat?.feed)
                if !cardSensitive && card.createdAt > (latestNonSensitiveByVault[vid]?.createdAt ?? .min) {
                    latestNonSensitiveByVault[vid] = card
                }
                if feedVaultIds.contains(vid) {
                    feedCardsByVault[vid, default: []].append(card)
                }
            }
        }
        let now = Date()
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let readFeedIds = Set(feedReadTracker.times.keys)
        let rememberedTopIds = FeedInteractionsStore.shared.topFeedCardIds(accountId: accountId)
        var out: [String: VaultPreview] = [:]
        for v in vaults {
            if v.isWithheld {
                out[v.id] = VaultPreview(lastAt: 0, preview: v.isEncrypted ? "Waiting to be let in" : "Set a PIN to view", timeLabel: "")
            } else if lockedVaults.contains(v.id) {
                let lastAt = index.lockedLastAt[v.id] ?? 0
                let display = v.resolveLockedDisplay(locked: true)
                out[v.id] = VaultPreview(
                    lastAt: lastAt,
                    preview: display.preview ?? "",
                    timeLabel: lastAt > 0 ? Self.formatChatTime(lastAt, now: now, nowMs: nowMs) : ""
                )
            } else if v.isFeedSpace, let last = latestByVault[v.id] {
                let picked = FeedDigest.pickTopFeedPreviewCard(
                    cards: feedCardsByVault[v.id] ?? [],
                    vault: v,
                    vaultById: vaultById,
                    nowMs: nowMs,
                    readFeedIds: readFeedIds,
                    rememberedTopId: rememberedTopIds[v.id]
                )
                if let top = picked.card {
                    let parsedTitle = top.feed.map { FeedDisplay.parseFeedTitle(feed: $0, rawTitle: top.title).displayTitle } ?? ""
                    let text = Translations.shared.translatedSnippetForCard(top, model: self)
                        ?? (parsedTitle.isEmpty ? top.displayTitle : parsedTitle)
                    out[v.id] = VaultPreview(
                        lastAt: last.createdAt,
                        preview: text,
                        timeLabel: Self.formatChatTime(top.createdAt, now: now, nowMs: nowMs)
                    )
                } else {
                    let fallback = picked.onlySensitiveHidden
                        ? "Sensitive posts hidden"
                        : (v.chat?.description.flatMap { $0.isEmpty ? nil : $0 } ?? "No posts yet")
                    out[v.id] = VaultPreview(
                        lastAt: last.createdAt,
                        preview: fallback,
                        timeLabel: Self.formatChatTime(last.createdAt, now: now, nowMs: nowMs)
                    )
                }
            } else if let last = latestNonSensitiveByVault[v.id] {
                let ownIds = [accountId, v.my_alias_id].compactMap(\.self)
                let own = last.author.map { ownIds.contains($0.id) } ?? false
                let text: String
                if last.viewOnce {
                    text = last.displayTitle
                } else if last.type == .note && last.serviceKind == .pinned && own {
                    text = SpaceEvents.pinLine(who: "You", quote: last.replyTo?.preview)
                } else {
                    text = Translations.shared.translatedSnippetForCard(last, model: self) ?? last.displayTitle
                }
                let others = othersByVault[v.id]?.count ?? 0
                let showPrefix = v.isChatSpace && !v.isSavedMessages && !v.isOneOnOne(others: others) && !last.isService
                let preview: String
                if showPrefix, let author = last.author {
                    preview = "\(own ? "You" : author.name): \(text)"
                } else {
                    preview = text
                }
                out[v.id] = VaultPreview(lastAt: last.createdAt, preview: preview, timeLabel: Self.formatChatTime(last.createdAt, now: now, nowMs: nowMs))
            } else if let hiddenLast = latestByVault[v.id] {
                out[v.id] = VaultPreview(
                    lastAt: hiddenLast.createdAt,
                    preview: "Sensitive posts hidden",
                    timeLabel: Self.formatChatTime(hiddenLast.createdAt, now: now, nowMs: nowMs)
                )
            } else {
                out[v.id] = VaultPreview(lastAt: 0, preview: v.chat?.description.flatMap { $0.isEmpty ? nil : $0 } ?? (v.isFeedSpace ? "No posts yet" : "No messages yet"), timeLabel: "")
            }
        }
        return (out, othersByVault.mapValues(\.count))
    }

    private(set) var spaceEventsByVault: [String: [SpaceEvent]] = [:]
    /// Cached shared-space members formatted for `@mention` autocomplete and bubble pill highlighting.
    private(set) var spaceMembersByVault: [String: [Aliases.SpaceMemberItem]] = [:]

    func loadSpaceEvents(_ vaultId: String) async {
        guard let expectedAccount = account?.id,
              let vault = vault(vaultId), (vault.members ?? 1) > 1, !lockedVaults.contains(vaultId), !vault.isWithheld else { return }
        if let events = try? await api.spaceEvents(vaultId), account?.id == expectedAccount {
            spaceEventsByVault[vaultId] = events
        }
    }

    func loadSpaceMembers(_ vaultId: String) async {
        guard let expectedAccount = account?.id,
              let vault = vault(vaultId), (vault.members ?? 1) > 1, !lockedVaults.contains(vaultId), !vault.isWithheld else { return }
        if let people = try? await api.vaultPeople(vaultId), account?.id == expectedAccount {
            spaceMembersByVault[vaultId] = Aliases.spaceMemberItems(from: people, accountId: expectedAccount)
        }
    }

    /// Author stamped on entries written into `vaultId`, using the space's anonymous alias if joined anonymously.
    func author(forVault vaultId: String?) -> CardAuthor? {
        let me = account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
        return Aliases.authorForVault(me, vault: vaultId.flatMap { vault($0) })
    }

    /// Copies the direct `/journal/<id>` URL for an entry and informs the user of its access scope.
    func copyEntryLink(_ card: Card) {
        let url = Aliases.directEntryURL(site: api.site, cardId: card.id).absoluteString
        Clipboard.copy(url)
        let shared = (vault(card.vaultId)?.members ?? 1) > 1
        say(shared ? "Link copied — anyone in this space can open it" : "Link copied — only you can open it unless shared")
    }

    private struct AuthorNamesKey: Equatable {
        let index: Int
        let sharedInto: Int
    }
    @ObservationIgnored private var authorNamesMemo: (key: AuthorNamesKey, byVault: [String: [String: String]])?

    /// `author.id -> author.name` for everyone who has written in `vaultId`, cached until `index` or `sharedInto` changes.
    func authorNames(in vaultId: String) -> [String: String] {
        // Read tracked properties before checking the cache so views redraw when either changes.
        _ = index
        _ = sharedInto
        let key = AuthorNamesKey(index: indexVersion, sharedInto: sharedIntoVersion)
        if let memo = authorNamesMemo, memo.key == key {
            if let names = memo.byVault[vaultId] { return names }
        } else {
            authorNamesMemo = (key, [:])
        }
        let names = ChatDisplay.authorNamesById(index.live.filter { $0.vaultId == vaultId || sharedInto[$0.id]?.contains(vaultId) == true })
        authorNamesMemo?.byVault[vaultId] = names
        return names
    }

    private static func formatChatTime(_ ms: Int64, now: Date, nowMs: Int64) -> String {
        guard ms > 0 else { return "" }
        let diff = nowMs - ms
        if diff >= 0 && diff < 60_000 { return "now" }
        if diff >= 0 && diff < 60 * 60_000 { return "\(diff / 60_000)m" }
        let date = Date(timeIntervalSince1970: Double(ms) / 1000)
        let cal = Calendar.current
        if cal.isDate(date, inSameDayAs: now) { return date.formatted(date: .omitted, time: .shortened) }
        if cal.isDateInYesterday(date) { return "Yesterday" }
        if diff >= 0 && diff < 6 * 24 * 60 * 60_000 { return date.formatted(.dateTime.weekday(.abbreviated)) }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
    /// Entries changed here that the server doesn't have yet, as the web marks them.
    private(set) var unsynced: Set<String> = []
    /// Private vaults opened with their PIN on this device, until the app locks them again.
    private(set) var openVaults: Set<String> = []
    /// Locking open vaults by themselves and slowing PIN guesses, as the web's `VaultLocks` (`VaultGuard.swift`).
    @ObservationIgnored var idleLock: Task<Void, Never>?
    @ObservationIgnored var pinFailures = 0
    @ObservationIgnored var pinBlockedUntil = Date.distantPast
    private(set) var sync: SyncEngine?
    @ObservationIgnored private var live: LiveSync?
    @ObservationIgnored private var liveActive = true
    @ObservationIgnored private var liveToggleTask: Task<Void, Never>?
    @ObservationIgnored private var accountGeneration: UInt64 = 0
    @ObservationIgnored private var accountTransition: Task<Void, Never>?
    @ObservationIgnored private var beginExtrasTask: Task<Void, Never>?
    @ObservationIgnored private(set) var lockEpoch: UInt64 = 0
    @ObservationIgnored private var beforeLockFlushes: [UUID: () -> Void] = [:]
    @ObservationIgnored private var inflightWrites: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private var knownCardIds: Set<String> = []
    /// Whether `knownCardIds` holds the open account's cards yet: its first refresh fills it without notifying, so
    /// opening an account, or switching to one, never notifies of what was already there.
    @ObservationIgnored private var knownCardsSeeded = false
    @ObservationIgnored private var askedQuickNotes = false
    @ObservationIgnored private var autoArchiving = false
    @ObservationIgnored private var lastChatNotifiedAt: [String: Int64] = [:]

    func setLiveActive(_ active: Bool) {
        if active, !liveActive { activeSince = Repository.milliseconds() }
        if !active, !feedReadOutbox.pending.isEmpty { Task { await syncFeedReads() } }
        liveActive = active
        presence.setAppActive(active, model: self)
        calls.setAppActive(active, model: self)
        entryReminders.setActive(active, model: self)
        guard let live else { return }
        let prev = liveToggleTask
        liveToggleTask = Task {
            await prev?.value
            await live.setActive(active)
        }
    }

    @discardableResult
    private func enqueueAccountTransition(_ work: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let prev = accountTransition
        let next = Task { @MainActor in
            await prev?.value
            await work()
        }
        accountTransition = next
        return next
    }

    /// Registers a synchronous flush callback invoked immediately before locking vaults (while E2EE keys are still open).
    @discardableResult
    func registerBeforeLockFlush(_ flush: @escaping () -> Void) -> UUID {
        let id = UUID()
        beforeLockFlushes[id] = flush
        return id
    }

    func unregisterBeforeLockFlush(_ id: UUID) {
        beforeLockFlushes.removeValue(forKey: id)
    }

    private func runBeforeLockFlushes() {
        for flush in Array(beforeLockFlushes.values) {
            flush()
        }
    }

    /// Waits for all queued local repository writes and SQLite actor mutations to finish.
    func flushInflightWrites() async {
        let pending = Array(inflightWrites.values)
        for task in pending { await task.value }
        await repo.settled()
    }
    /// What a toast says, with an action to undo, for a moment.
    var toast: Toast?
    /// Active post-copy style offer (10s window) so `CopyCorner` on macOS can re-copy in another style.
    var copyOffer: CopyOffer?
    @ObservationIgnored private var copyOfferTask: Task<Void, Never>?
    var uploads = UploadState()

    func setCopyOffer(_ offer: CopyOffer?) {
        copyOfferTask?.cancel()
        copyOffer = offer
        guard let offer else { return }
        let offerId = offer.id
        copyOfferTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            guard !Task.isCancelled, let self, self.copyOffer?.id == offerId else { return }
            self.copyOffer = nil
        }
    }

    // MARK: - Open Windows Registry

    private struct WeakWindow {
        weak var value: WindowState?
    }
    @ObservationIgnored private var openWindows: [WeakWindow] = []
    @ObservationIgnored private weak var lastActiveWindow: WindowState?
    @ObservationIgnored private var appServicesStarted = false
    @ObservationIgnored private var periodicSyncTask: Task<Void, Never>?

    var activeWindow: WindowState? {
        if let last = lastActiveWindow { return last }
        openWindows.removeAll { $0.value == nil }
        return openWindows.first?.value
    }

    func registerWindow(_ window: WindowState) {
        openWindows.removeAll { $0.value == nil || $0.value === window }
        openWindows.append(WeakWindow(value: window))
        if lastActiveWindow == nil { lastActiveWindow = window }
        window.bind(to: self)
        window.syncAccount(model: self)
    }

    func unregisterWindow(_ window: WindowState) {
        let wasActive = lastActiveWindow === window
        let oldPage = window.page
        openWindows.removeAll { $0.value == nil || $0.value === window }
        if wasActive {
            lastActiveWindow = openWindows.last?.value
            handleFocusTransition(from: oldPage, to: lastActiveWindow?.page)
        }
    }

    func markWindowActive(_ window: WindowState) {
        let oldWindow = lastActiveWindow
        let oldPage = oldWindow?.page
        lastActiveWindow = window
        if let oldWindow, oldWindow !== window {
            handleFocusTransition(from: oldPage, to: window.page)
        }
    }

    func syncAllWindows() {
        openWindows.removeAll { $0.value == nil }
        for entry in openWindows {
            entry.value?.syncAccount(model: self)
        }
    }

    func pruneDeletedVaultInWindows(_ vaultId: String) {
        openWindows.removeAll { $0.value == nil }
        for entry in openWindows {
            entry.value?.pruneDeletedVault(vaultId)
        }
    }

    func startAppServicesIfNeeded(_ setup: () -> Void) {
        guard !appServicesStarted else { return }
        appServicesStarted = true
        setup()
    }

    func startPeriodicSyncIfNeeded() {
        guard periodicSyncTask == nil else { return }
        periodicSyncTask = Task { [weak self] in
            guard let self else { return }
            await self.syncPeriodically()
        }
    }

    func consumeLaunchPage() -> Page? {
        defer { launchPage = nil }
        return launchPage
    }

    /// `target` is the place among every entry shown, the moved one included, where the drop line was drawn: above
    /// the entry at that place. `moveInStack` counts the other entries only.
    func reorderStack(_ stack: Card, moving id: String, to target: Int) {
        guard canEdit(stack) else { return }
        let list = stack.stack ?? []
        let shown = index.stackEntries(stack).map(\.id)
        let from = shown.firstIndex(of: id) ?? shown.count
        let next = moveInStack(list, shown: shown, id: id, to: from < target ? target - 1 : target)
        guard next != list else { return }
        update(stack.id) { $0.stack = next }
    }
    /// View only, for reading without changing anything by mistake.
    var viewOnly = false
    private(set) var today = DateKey.today() {
        didSet { if today != oldValue { scheduleNewDay() } }
    }
    @ObservationIgnored private var dayTimer: Timer?

    /// Moves `today` on at midnight, as the web's `useToday`, so "Yesterday" and what's due stay right in an app left
    /// open overnight.
    func scheduleNewDay() {
        dayTimer?.invalidate()
        let next = Calendar.current.startOfDay(for: Date().addingTimeInterval(86_400)).addingTimeInterval(1)
        dayTimer = Timer(fire: next, interval: 0, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.newDay() }
        }
        RunLoop.main.add(dayTimer!, forMode: .common)
    }

    /// The day as it is now; also called as the app comes back to the front.
    func newDay() {
        let now = DateKey.today()
        if now != today { today = now } else { scheduleNewDay() }
    }

    /// The signed-in account's own database on this device; each account has one.
    private(set) var repo: Repository
    /// Every account signed in on this device, the newest sign-in first.
    private(set) var accounts: [Account] = []
    /// Shows the sign-in to add another account.
    var addingAccount = false
    private let site: URL
    /// A refresh is running for local changes, and whether another change came after it started.
    @ObservationIgnored private var refreshing = false
    @ObservationIgnored private var refreshAgain = false
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    /// The page `-page` asks for at launch, shown once the account opens.
    @ObservationIgnored private var launchPage: Page?
    @ObservationIgnored private var telemetryClient: TelemetryClient?
    @ObservationIgnored private var telemetryConfig: TelemetryConfig?
    @ObservationIgnored private var telemetryFlushTask: Task<Void, Never>?
    @ObservationIgnored private var currentTelemetryRoute = "/journal"
    @ObservationIgnored private var initialPageTrackedForSession = false
    @ObservationIgnored private var lastSearchTrackedAt: TimeInterval = 0

    init(site: URL = ServerAPI.production) {
        self.site = site
        // `-page vaults` at launch opens on that page, for testing.
        if let key = UserDefaults.standard.string(forKey: "page"), let named = Page.destinations.first(where: { $0.key == key }) { launchPage = named.page }
        repo = try! Repository(path: ":memory:")
        AppModel.sharedCaptureModel = self
        enqueueAccountTransition { [weak self] in
            await self?.start()
        }
    }

    private static let accountKey = AppBuild.kept("account")
    private static let accountsKey = AppBuild.kept("accounts")
    private static let currentKey = AppBuild.kept("currentAccount")

    /// An account's own database on this device.
    static func database(for id: String) -> String { AppBuild.folder.appending(path: "notes-\(id).sqlite").path }

    private func saveAccounts() { UserDefaults.standard.set(try? JSONEncoder().encode(accounts), forKey: Self.accountsKey) }

    private func start() async {
        accounts = (UserDefaults.standard.data(forKey: Self.accountsKey)).flatMap { try? JSONDecoder().decode([Account].self, from: $0) } ?? []
        // From before several accounts could be signed in: the one account, its token and its database move over.
        if accounts.isEmpty, let data = UserDefaults.standard.data(forKey: Self.accountKey), let saved = try? JSONDecoder().decode(Account.self, from: data) {
            if let token = Keychain.token() {
                Keychain.save(token, for: saved.id)
                cachedAPI = nil
                Keychain.clear(for: "session")
            }
            // SQLite keeps recent writes in a -wal file beside the database: all three move together.
            let old = AppBuild.folder.appending(path: "notes.sqlite").path
            let new = Self.database(for: saved.id)
            if FileManager.default.fileExists(atPath: old), !FileManager.default.fileExists(atPath: new) {
                for suffix in ["", "-wal", "-shm"] where FileManager.default.fileExists(atPath: old + suffix) {
                    try? FileManager.default.moveItem(atPath: old + suffix, toPath: new + suffix)
                }
            }
            accounts = [saved]
            saveAccounts()
            UserDefaults.standard.removeObject(forKey: Self.accountKey)
        }
        let current = UserDefaults.standard.string(forKey: Self.currentKey)
        if let account = accounts.first(where: { $0.id == current }) ?? accounts.first, let token = Keychain.token(for: account.id) {
            await open(account: account, token: token)
        } else {
            phase = .signedOut
        }
    }

    /// True while an async vault lock scrub is draining in-flight writes and rebuilding the locked index.
    private(set) var scrubbingLock = false
    @ObservationIgnored private var scrubbingLocks = 0

    /// Awaits any in-flight startup or account-switch transition (used by iOS background refresh).
    func waitForAccountReady() async {
        await accountTransition?.value
    }

    /// Opens an account's database and starts syncing it.
    private func open(account: Account, token: String, initialVaults: [Vault]? = nil) async {
        accountGeneration &+= 1
        lockEpoch &+= 1
        refreshes += 1
        let gen = accountGeneration
        beginExtrasTask?.cancel()
        beginExtrasTask = nil
        liveToggleTask?.cancel()
        liveToggleTask = nil
        notionAutoSync.stop()
        calendarAutoSync.stop()
        driveAutoBackup.stop()
        if let old = live { live = nil; await old.stop() }
        if let oldSync = sync { sync = nil; await oldSync.stop() }
        BubbleMemo.clear()
        Drafts.shared.detach()
        AttachmentKeeper.shared.reset()
        entryReminders.reset()
        // What it asks is of the account just left.
        if toast?.choices.isEmpty == false { toast = nil }
        ViewOnceStore.shared.clear()
        VoicePlayback.shared.stop()
        LiveLocationTracker.shared.stopAll()
        Transcriber.shared.reset()
        Feedback.shared.reset()
        Trail.shared.clear()
        LinkPreviews.shared.reset()
        FeedCommentSummaries.shared.clear()
        FeedPttComments.shared.clear()
        KeptFeedFilters.shared.clear()
        PhotoShapes.shared.reset()
        FeedSignalsStore.shared.setAccount("")
        FeedAutoSummarizeStore.shared.clear()
        FeedInteractionsStore.shared.clear()
        FeedDigestCacheStore.shared.clearMemory()
        FeedPassStore.shared.clearMemory()
        Reminders.clearAll()
        Task {
            await PttCommentThumbLoader.shared.clearCache()
            await ShortMediaCache.shared.clear()
        }
        presence.reset()
        calls.reset()
        setCopyOffer(nil)
        flushTelemetry()
        knownCardIds = []
        knownCardsSeeded = false
        lastChatNotifiedAt = [:]
        cards = []
        index = CardIndex()
        indexed = ([], [])
        vaults = []
        openVaults = []
        loaded = false
        spaceEventsByVault = [:]
        spaceMembersByVault = [:]
        authorNamesMemo = nil
        forgetPhotoCardIndex()
        rawPhotoPlaces = []
        Attachments.shared.forgetTempFiles()
        photoPlaces = [:]
        placePatches = [:]
        photoVision = [:]
        photoVisionVectors = [:]
        placeRecords = [:]
        looks.forget()
        forgetPhotoText()
        visionQueryCache = [:]
        visionStopRequested = true
        visionProgress = VisionScanProgress()
        searchTask?.cancel()
        searchedVersion = -1
        readySearch = nil
        let oldRepo = repo
        let pendingWrites = Array(inflightWrites.values)
        for task in pendingWrites { await task.value }
        await oldRepo.settled()
        oldRepo.keyring.forgetAll()
        await oldRepo.purgeDecryptedCache()
        guard gen == accountGeneration else { return }
        repo = try! Repository(path: Self.database(for: account.id))
        if let initialVaults {
            try? await repo.putVaults(initialVaults)
        }
        await repo.onChange { [weak self] in
            Task { @MainActor in self?.changed() }
        }
        UserDefaults.standard.set(account.id, forKey: Self.currentKey)
        guard gen == accountGeneration else { return }
        await begin(account: account, token: token, generation: gen)
    }

    /// Switches to another account signed in on this device.
    func switchTo(_ account: Account) {
        guard account.id != self.account?.id, Keychain.token(for: account.id) != nil else { return }
        enqueueAccountTransition { [weak self] in
            guard let self, account.id != self.account?.id, let token = Keychain.token(for: account.id) else { return }
            await self.open(account: account, token: token)
        }
    }

    private func begin(account: Account, token: String, generation: UInt64) async {
        self.account = account
        askedQuickNotes = false
        autoArchiving = false
        await repo.setMainVault("vault-\(account.id)")
        guard generation == accountGeneration else { return }
        if let id = try? await repo.deviceId() { device = (id, Self.deviceName) }
        guard generation == accountGeneration else { return }
        let sessionApi = ServerAPI(site: site, token: token, device: device)
        let engine = SyncEngine(repo: repo, api: sessionApi, onSynced: { [weak self] in
            guard let self, self.accountGeneration == generation else { return }
            Task { await self.refresh() }
        })
        sync = engine
        startTelemetry(api: sessionApi)
        let repoRef = repo
        let liveClient = LiveSync(
            site: site,
            token: token,
            getCursor: { (try? await repoRef.cursor()) ?? 0 },
            onSync: { [weak self] news in
                if let self {
                    Task { @MainActor in
                        guard self.accountGeneration == generation else { return }
                        await self.calls.refreshActiveCalls(model: self)
                        self.entryReminders.refresh(model: self)
                    }
                }
                // This device's own save wakes it too: once the sync that pushed it has pulled up to the server's
                // newest, there's nothing more to fetch, so it doesn't sync all over again.
                await engine.settled()
                if !news.comments && !news.changed, await engine.state == .idle, ((try? await repoRef.cursor()) ?? 0) >= news.seq { return true }
                await engine.sync()
                let ok = await engine.state == .idle
                if ok, let self {
                    Task { @MainActor in
                        guard self.accountGeneration == generation else { return }
                        Translations.shared.upgradeDeviceFallbacksIfNeeded(model: self)
                    }
                }
                return ok
            },
            onReads: { [weak self] in
                guard let self, await self.accountGeneration == generation else { return false }
                // Which posts are read, and how far each space was seen.
                await Drafts.shared.sync()
                return await self.syncFeedReads()
            }
        )
        live = liveClient
        Drafts.shared.switchAccount(id: account.id, api: ServerAPI(site: site, token: token, device: device))
        Drafts.shared.onArrived = { [weak self] kind, key, value in
            guard let self, self.accountGeneration == generation else { return }
            if kind == "seen" {
                self.applyRemoteSeen(vaultId: key, raw: value)
            } else if kind == "stickers" {
                self.stickers.applyRemoteDraft(key: key, value: value)
            } else if kind == TranslationCore.draftKind {
                Translations.shared.applyRemoteDraft(key: key, value: value)
            }
        }
        hydrateSeenFromDrafts()
        stickers.hydrateFromCachedDrafts()
        await Translations.shared.bindAccount(repo: repo, accountId: account.id)
        guard generation == accountGeneration else { return }
        // Bind ViewOnceStore before phase = .signedIn so Account B's bubbles never read/write Account A's viewed set.
        ViewOnceStore.shared.switchAccount(account.id)
        phase = .signedIn
        await refresh()
        guard generation == accountGeneration else { return }
        await loadPhotoPlacesCache()
        guard generation == accountGeneration else { return }
        await loadPhotoVisionCache()
        guard generation == accountGeneration else { return }
        await engine.sync()
        guard generation == accountGeneration else { return }
        entryReminders.refresh(model: self)
        ensureQuickNotes()
        autoArchiveIfDue()
        pruneExpiredDisappearingIfDue()
        let syncAccountId = account.id
        let fetchVersion = featuresVersion
        beginExtrasTask?.cancel()
        beginExtrasTask = Task { [weak self] in
            guard let self, !Task.isCancelled, self.accountGeneration == generation else { return }
            await ViewOnceStore.shared.refresh(api: sessionApi)
            guard !Task.isCancelled, self.accountGeneration == generation else { return }
            if let remoteFeatures = try? await sessionApi.features(),
               !Task.isCancelled,
               self.accountGeneration == generation,
               self.account?.id == syncAccountId,
               self.featuresVersion == fetchVersion {
                self.features = remoteFeatures
                self.saveFeaturesCache(remoteFeatures, for: syncAccountId)
            }
            guard !Task.isCancelled, self.accountGeneration == generation else { return }
            await Drafts.shared.sync()
            await self.syncFeedReads()
            guard !Task.isCancelled, self.accountGeneration == generation else { return }
            if self.account?.id == syncAccountId {
                self.stickers.seedEmptyDraftsIfNeeded()
            }
            await self.syncPhotoPlaces()
            guard !Task.isCancelled, self.accountGeneration == generation else { return }
            await self.syncPhotoVision()
            guard !Task.isCancelled, self.accountGeneration == generation else { return }
            await Translations.shared.syncFromServer(model: self)
            guard !Task.isCancelled, self.accountGeneration == generation else { return }
            await Translations.shared.refreshUsage(model: self)
            guard !Task.isCancelled, self.accountGeneration == generation else { return }
            Translations.shared.upgradeDeviceFallbacksIfNeeded(model: self)
        }
        // A session that ended keeps everything here, as on the web: `SessionBanner` asks to sign in again.
        if engine.state != .signedOut, liveActive, generation == accountGeneration {
            await liveClient.setActive(true)
            guard generation == accountGeneration, liveActive else { return }
            presence.startOnlinePolling(model: self)
            calls.startPollingIfNeeded(model: self)
        }
    }

    // MARK: - Telemetry & Crash Reporting

    private func startTelemetry(api: ServerAPI) {
        let client = TelemetryClient(
            appVersion: AppBuild.version,
            isEnabled: { DisplayPrefs.isTelemetryEnabled },
            sendEvents: { platform, events in
                try await api.sendTelemetryEvents(platform: platform, events: events)
            },
            sendError: { platform, version, route, name, message in
                try await api.sendTelemetryError(
                    platform: platform,
                    appVersion: version,
                    route: route,
                    errorName: name,
                    message: message
                )
            }
        )
        telemetryClient = client
        initialPageTrackedForSession = false
        let existingConfig = telemetryConfig
        let pendingCrash = Crashes.consumeForTelemetry()
        let initialRoute = activeWindow.map { Self.telemetryRoute(for: $0.page) } ?? currentTelemetryRoute
        currentTelemetryRoute = initialRoute

        Task { [weak self] in
            if let existingConfig {
                await client.configure(existingConfig)
            } else if let fetched = try? await api.telemetryConfig() {
                await client.configure(fetched)
                self?.telemetryConfig = fetched
            }
            if let pendingCrash {
                let lastRoute = TelemetryScrubber.routeFromTrailLabel(
                    pendingCrash.trail.last(where: { $0.kind == "page" })?.what
                )
                await client.reportSavedCrash(
                    rawError: pendingCrash.error,
                    crashVersion: pendingCrash.version,
                    lastRoute: lastRoute
                )
            }
            if self?.initialPageTrackedForSession == false {
                self?.initialPageTrackedForSession = true
                await client.track("page_viewed", route: initialRoute)
                self?.scheduleTelemetryFlush()
            }
        }
    }

    func trackPage(_ page: Page) {
        let route = Self.telemetryRoute(for: page)
        currentTelemetryRoute = route
        guard telemetryClient != nil else { return }
        initialPageTrackedForSession = true
        trackEvent("page_viewed", route: route)
    }

    func trackEvent(_ event: String, route: String? = nil) {
        guard let client = telemetryClient, DisplayPrefs.shared.telemetryEnabled else { return }
        let targetRoute = route ?? currentTelemetryRoute
        Task {
            await client.track(event, route: targetRoute)
        }
        scheduleTelemetryFlush()
    }

    func flushTelemetry() {
        telemetryFlushTask?.cancel()
        telemetryFlushTask = nil
        guard let client = telemetryClient else { return }
        Task { await client.flush() }
    }

    func clearPendingTelemetry() {
        telemetryFlushTask?.cancel()
        telemetryFlushTask = nil
        guard let client = telemetryClient else { return }
        Task { await client.clearPending() }
    }

    private func scheduleTelemetryFlush() {
        guard telemetryFlushTask == nil else { return }
        telemetryFlushTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(15))
            guard !Task.isCancelled else { return }
            self?.telemetryFlushTask = nil
            if let client = self?.telemetryClient {
                await client.flush()
            }
        }
    }

    private static func telemetryRoute(for page: Page) -> String {
        switch page {
        case .journal(let f):
            if f.vaultId != nil && !f.across { return "/vault/:id" }
            return f.archived ? "/archive" : "/journal"
        case .trash:
            return "/trash"
        case .history:
            return "/history"
        case .calendar:
            return "/calendar"
        case .timeline:
            return "/timeline"
        case .map:
            return "/map"
        case .photos:
            return "/photos"
        case .links:
            return "/links"
        case .files:
            return "/files"
        case .spaceSettings:
            return "/vault/:id"
        case .tags:
            return "/tags"
        case .reminders:
            return "/reminders"
        case .vaults:
            return "/vaults"
        case .settings:
            return "/settings"
        }
    }

    /// Signed in, on its own or as another account: it goes first in the list, and is opened.
    func signedIn(_ info: SessionInfo, token: String) async {
        let task = enqueueAccountTransition { [weak self] in
            guard let self else { return }
            Keychain.save(token, for: info.user.id)
            self.cachedAPI = nil
            if let initialFeatures = info.features {
                self.saveFeaturesCache(initialFeatures, for: info.user.id)
            }
            self.accounts = [info.user] + self.accounts.filter { $0.id != info.user.id }
            self.saveAccounts()
            self.addingAccount = false
            await self.open(account: info.user, token: token, initialVaults: info.vaults)
        }
        await task.value
    }

    /// Signs this account out of this device: its database, token and drafts go, unless changes or photos aren't on the
    /// server yet, as on the web: those stay, to sync at its next sign-in here. Another account signed in here is
    /// opened instead, if there is one.
    func signOut() { leave(keepingUnsent: true) }

    /// Signs out of an account just deleted: all of it goes.
    func forgetAccount() { leave(keepingUnsent: false) }

    private func leave(keepingUnsent: Bool) {
        guard let leaving = account else { return }
        accountGeneration &+= 1
        lockEpoch &+= 1
        let leaveGen = accountGeneration
        beginExtrasTask?.cancel()
        beginExtrasTask = nil
        liveToggleTask?.cancel()
        liveToggleTask = nil
        LiveLocationTracker.shared.stopAll()
        ViewOnceStore.shared.clear()
        notionAutoSync.stop()
        calendarAutoSync.stop()
        driveAutoBackup.stop()
        let token = Keychain.token(for: leaving.id)
        Keychain.clear(for: leaving.id)
        accounts.removeAll { $0.id == leaving.id }
        saveAccounts()
        let old = repo
        let pendingWrites = Array(inflightWrites.values)
        // A refresh still reading the old one would show its cards again.
        repo = try! Repository(path: ":memory:")
        refreshes += 1
        // Its photos and files on this device: what its cards hold (including companion originals/motion/edited), read before they go.
        var held = Set<String>()
        for page in cards.flatMap({ [$0.content] + $0.morePages }) {
            held.formUnion(Doc.photoIds(page))
            held.formUnion(Doc.photoOriginalIds(page))
            for file in Doc.files(page) {
                held.insert(file.id)
                if let poster = file.poster { held.insert(poster) }
            }
        }
        let oldLive = live
        let oldSync = sync
        oldSync?.cancel()
        BubbleMemo.clear()
        flushTelemetry()
        telemetryClient = nil
        live = nil
        account = nil
        sync = nil
        knownCardIds = []
        knownCardsSeeded = false
        lastChatNotifiedAt = [:]
        cards = []
        index = CardIndex()
        searchTask?.cancel()
        searchedVersion = -1
        readySearch = nil
        lastSearch = nil
        indexed = ([], [])
        vaults = []
        openVaults = []
        loaded = false
        spaceEventsByVault = [:]
        spaceMembersByVault = [:]
        authorNamesMemo = nil
        forgetPhotoCardIndex()
        rawPhotoPlaces = []
        photoPlaces = [:]
        placePatches = [:]
        photoVision = [:]
        photoVisionVectors = [:]
        placeRecords = [:]
        looks.forget()
        people.unload()
        presence.reset()
        calls.reset()
        setCopyOffer(nil)
        Drafts.shared.detach()
        forgetPhotoText()
        visionQueryCache = [:]
        visionStopRequested = true
        visionProgress = VisionScanProgress()
        syncAllWindows()
        // Its todos remind no more; the next account's are scheduled once it opens.
        DeviceUnlock.clearAccount(leaving.id)
        Drafts.shared.clearMemory()
        Translations.shared.detachAccount()
        entryReminders.reset()
        // What it asks is of the account just left.
        if toast?.choices.isEmpty == false { toast = nil }
        AttachmentKeeper.shared.reset()
        Transcriber.shared.reset()
        Feedback.shared.reset()
        Trail.shared.clear()
        LinkPreviews.shared.reset()
        FeedCommentSummaries.shared.clear()
        FeedPttComments.shared.clear()
        KeptFeedFilters.shared.clear()
        PhotoShapes.shared.reset()
        FeedSignalsStore.shared.setAccount("")
        FeedAutoSummarizeStore.shared.clear(accountId: leaving.id)
        FeedInteractionsStore.shared.clear(accountId: leaving.id)
        FeedDigestCacheStore.shared.clear(accountId: leaving.id)
        FeedPassStore.shared.clear(accountId: leaving.id)
        Task {
            await PttCommentThumbLoader.shared.clearCache()
            await ShortMediaCache.shared.clear()
        }
        VoicePlayback.shared.stop()
        Reminders.clearAll()
        Attachments.shared.forgetThumbnails()
        Attachments.shared.forgetTempFiles()
        let signOutSite = site
        enqueueAccountTransition { [weak self] in
            if let oldLive { await oldLive.stop() }
            if let oldSync { await oldSync.stop() }
            for task in pendingWrites { await task.value }
            await old.settled()
            await old.purgeDecryptedCache()
            var keep = false
            if keepingUnsent {
                let unsent = (try? await old.hasUnsent()) ?? true
                keep = unsent || Attachments.shared.pending.contains { $0.account == leaving.id }
            }
            if keep {
                old.keyring.forgetAll()
            } else {
                Drafts.shared.forget(accountId: leaving.id)
                self?.forgetVaultSeen(accountId: leaving.id)
                self?.forgetFeedReadState(accountId: leaving.id)
                self?.forgetFeaturesCache(accountId: leaving.id)
                UserDefaults.standard.removeObject(forKey: AppBuild.kept("lastSpace:\(leaving.id)"))
                ViewOnceStore.forget(accountId: leaving.id)
                DriveAutoBackupService.forget(accountId: leaving.id)
                self?.stickers.forget(accountId: leaving.id)
                try? await old.clear()
                Attachments.shared.forget(account: leaving.id, ids: held)
                Feedback.shared.forget(account: leaving.id)
                WindowState.forgetSaved(accountId: leaving.id)
                self?.people.forget(accountId: leaving.id)
                self?.telegram.forget(accountId: leaving.id)
                // SQLite's write-ahead log and its index go with it.
                for suffix in ["", "-wal", "-shm"] { try? FileManager.default.removeItem(atPath: Self.database(for: leaving.id) + suffix) }
            }
            // Best-effort remote session revocation never blocks local cleanup or immediate re-sign-in.
            if let token {
                Task { await ServerAPI(site: signOutSite, token: token).signOut() }
            }
            guard let self, self.accountGeneration == leaveGen else { return }
            if let next = self.accounts.first, let t = Keychain.token(for: next.id) {
                await self.open(account: next, token: t)
            } else {
                self.phase = .signedOut
            }
        }
    }

    /// Updates the signed-in account's avatar (`picture`) locally after changing custom avatar in Settings.
    func updateAccountPicture(_ picture: String?) {
        guard var current = account else { return }
        current.picture = picture
        account = current
        if let idx = accounts.firstIndex(where: { $0.id == current.id }) {
            accounts[idx].picture = picture
            saveAccounts()
        }
    }

    /// The server, as the open account. Kept once made, so the token is read from the Keychain only when the
    /// account or this device's ID changes, not on every use.
    var api: ServerAPI {
        if let cachedAPI { return cachedAPI }
        let made = ServerAPI(site: site, token: account.flatMap { Keychain.token(for: $0.id) }, device: device)
        cachedAPI = made
        return made
    }
    @ObservationIgnored private var cachedAPI: ServerAPI?
    @ObservationIgnored private var device: (id: String, name: String)? {
        didSet { cachedAPI = nil }
    }

    /// What this device calls itself in the history its account sees, as the web's "Safari on Mac".
    static var deviceName: String {
        #if os(macOS)
        return "Notes app on Mac"
        #else
        return UIDevice.current.userInterfaceIdiom == .pad ? "Notes app on iPad" : "Notes app on iPhone"
        #endif
    }
    var accountId: String { account?.id ?? "" }

    // MARK: Cards

    /// Local changes refresh the screens at once and sync shortly after.
    private func changed() {
        sync?.schedule()
        // A change made while a refresh is running may come after it read the cards, so one more runs after it.
        guard !refreshing else {
            refreshAgain = true
            return
        }
        refreshing = true
        refreshTask = Task {
            repeat {
                refreshAgain = false
                await refresh()
            } while refreshAgain
            refreshing = false
        }
    }

    /// Waits until the screens show the changes made so far, without reading everything again itself.
    func caughtUp() async {
        // The repository's change note reaches the main actor as a task of its own: let it start first.
        await Task.yield()
        await refreshTask?.value
    }

    /// Reads the cards and vaults again. Only what changed is set, so screens redraw only for it, and the index is
    /// built off the main thread, only when a card or what's locked changed.
    func refresh() async {
        refreshes += 1
        let run = refreshes
        let startEpoch = lockEpoch
        let repoRef = repo
        guard let all = try? await repoRef.allCards(), let vaults = try? await repoRef.vaults() else { return }
        guard repo === repoRef, run == refreshes, lockEpoch == startEpoch else { return }
        let shared = (try? await repoRef.sharedCards()) ?? []
        var into: SharedInto = [:]
        for share in (try? await repoRef.vaultShares()) ?? [] { into[share.card_id, default: []].append(share.vault_id) }
        let counts = (try? await repoRef.commentCounts()) ?? [:]
        let folders = (try? await repoRef.chatFolders()) ?? []
        let notifyDef = (try? await repoRef.notifyDefault()) ?? .all
        let waiting = (try? await repoRef.unsyncedIds()) ?? []
        let sorted = vaults.sorted { ($0.created_at, $0.id) < ($1.created_at, $1.id) }
        // A newer refresh, lock transition, or account switch has begun: discard stale results.
        guard repo === repoRef, run == refreshes, lockEpoch == startEpoch else { return }
        let prevVaults = self.vaults
        let vaultsChanged = prevVaults != sorted
        if vaultsChanged {
            let prevById = Dictionary(prevVaults.map { ($0.id, $0) }, uniquingKeysWith: { _, b in b })
            let isRestricted: (Vault) -> Bool = { v in
                v.isWithheld || v.hidden || v.isPrivate || v.isEncrypted || v.pin != nil || v.members_need_pin == true
            }
            let newlyRestrictedIds = Set(sorted.compactMap { v -> String? in
                guard isRestricted(v) else { return nil }
                if let prev = prevById[v.id], isRestricted(prev) { return nil }
                return v.id
            })
            if !newlyRestrictedIds.isEmpty {
                Reminders.clearDeliveredForVaults(newlyRestrictedIds)
            }
        }
        setIfChanged(\.today, DateKey.today())
        setIfChanged(\.vaults, sorted)
        Translations.shared.purgeDisallowedVaults(sorted) { [index] id in index.byId[id]?.vaultId ?? index.lockedCards[id] }
        if !sorted.isEmpty {
            let eligibleFeedCacheIds = Set(sorted.filter { FeedDigestCacheEngine.isVaultEligible($0, lockedVaults: lockedVaults) }.map(\.id))
            let ineligibleFeedIds = Set(sorted.map(\.id)).subtracting(eligibleFeedCacheIds)
            let openFeedIds = Set(sorted.filter(\.isOpenToFeedAi).map(\.id))
            FeedDigestCacheStore.shared.pruneIneligible(
                accountId: accountId,
                eligibleVaultIds: eligibleFeedCacheIds,
                openVaultIds: openFeedIds
            )
            FeedPassStore.shared.setOpenSpaces(openFeedIds, accountId: accountId)
            let spaceLangMap = Dictionary(
                uniqueKeysWithValues: sorted.map { ($0.id, FeedDigest.canonicalFeedLang($0.chat?.feed?.summaryLang)) }
            )
            FeedDigestCacheStore.shared.pruneMismatchedSpaceLangs(accountId: accountId, spaceSummaryLangByVault: spaceLangMap)
            if !ineligibleFeedIds.isEmpty {
                FeedAutoSummarizeStore.shared.purgeLockedVaults(ineligibleFeedIds)
                FeedSignalsStore.shared.purgeVaults(ineligibleFeedIds)
            }
        }
        setIfChanged(\.shared, shared)
        setIfChanged(\.sharedInto, into)
        setIfChanged(\.commentCounts, counts)
        setIfChanged(\.chatFolders, folders)
        setIfChanged(\.notifyDefault, notifyDef)
        setIfChanged(\.unsynced, waiting)
        ensureQuickNotes()
        let marks = all.map(CardMark.init)
        let locked = lockedVaults
        guard marks != indexed.marks || locked != indexed.locked else {
            loaded = true
            syncAllWindows()
            if vaultsChanged {
                Reminders.reschedule(
                    index,
                    vaults: sorted,
                    locked: locked,
                    entryReminders: entryReminders.reminders,
                    entryRemindersLoaded: entryReminders.loaded,
                    clockOffsetMs: entryReminders.clockOffsetMs,
                    accountId: accountId
                )
            }
            autoArchiveIfDue()
            return
        }
        let prevIndex = self.index
        let prevTodos = prevIndex.todos
        let sameLock = loaded && indexed.locked == locked
        let index = await Task.detached(priority: .userInitiated) {
            sameLock ? prevIndex.updating(nextCards: all, locked: locked) : CardIndex(all, locked: locked)
        }.value
        guard repo === repoRef, run == refreshes, lockEpoch == startEpoch else { return }
        indexed = (marks, locked)
        cards = all
        self.index = index
        loaded = true
        syncAllWindows()
        if !knownCardsSeeded {
            knownCardIds = Set(all.map(\.id))
            knownCardsSeeded = true
        } else {
            let arrived = all.filter { !knownCardIds.contains($0.id) }
            knownCardIds.formUnion(all.map(\.id))
            if !arrived.isEmpty && Reminders.on {
                notifyNewMessages(arrived, vaults: sorted, index: index, unsynced: waiting)
            }
        }
        Transcriber.shared.apply(model: self)
        if !sameLock || vaultsChanged || index.todos != prevTodos || !entryReminders.reminders.isEmpty || !entryReminders.loaded {
            Reminders.reschedule(
                index,
                vaults: sorted,
                locked: locked,
                entryReminders: entryReminders.reminders,
                entryRemindersLoaded: entryReminders.loaded,
                clockOffsetMs: entryReminders.clockOffsetMs,
                accountId: accountId
            )
        }
        entryReminders.pruneDeletedCards(index.byId, model: self)
        autoArchiveIfDue()
        pruneExpiredDisappearingIfDue()
    }

    private func notifyNewMessages(_ arrived: [Card], vaults: [Vault], index: CardIndex, unsynced: Set<String>) {
        let now = Date()
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let vaultById = Dictionary(uniqueKeysWithValues: vaults.map { ($0.id, $0) })
        let locked = lockedVaults
        let activeVaultIds: Set<String> = {
            guard liveActive else { return [] }
            openWindows.removeAll { $0.value == nil }
            var ids: Set<String> = []
            for entry in openWindows {
                if let w = entry.value, case .journal(let f) = w.page, let vid = f.vaultId, !locked.contains(vid) {
                    ids.insert(vid)
                }
            }
            return ids
        }()
        func privateMessageBody(for vault: Vault, count: Int) -> String {
            let d = vault.resolveLockedDisplay(locked: true)
            if vault.hidden || (!d.isDisguised && !d.showLockIcon) {
                return count > 1 ? "\(count) new messages" : "New message"
            }
            if d.isDisguised {
                return d.preview ?? (count > 1 ? "\(count) new messages" : "New message")
            }
            if count > 1 {
                return vault.isEncrypted ? "\(count) new encrypted messages" : "\(count) new private messages"
            }
            return vault.isEncrypted ? "New encrypted message" : "New private message"
        }
        // Coalesce per vault if several messages arrive in one sync batch.
        var byVault: [String: [(sender: String?, body: String, isReplyToMe: Bool)]] = [:]
        for card in arrived {
            guard !card.deleted, !unsynced.contains(card.id) else { continue }
            guard let vault = vaultById[card.vaultId], !vault.isArchived, (vault.members ?? 1) > 1 else { continue }
            guard !(vault.hidden && locked.contains(vault.id)) else { continue }
            guard !activeVaultIds.contains(vault.id) else { continue }
            if card.sealed {
                guard !card.silent, nowMs - card.updatedAt <= 10 * 60_000 else { continue }
                // Treat sealed E2EE arrivals as eligible even under "replies" mode since reply metadata is encrypted.
                byVault[vault.id, default: []].append((nil, privateMessageBody(for: vault, count: 1), true))
                continue
            }
            guard !card.silent else { continue }
            guard card.isEntry, !card.archived, !card.template else { continue }
            guard !card.isExpired(chat: vault.chat, now: nowMs) else { continue }
            guard nowMs - card.createdAt <= 10 * 60_000 else { continue }
            guard let author = card.author, !Presence.isOwnAuthor(author.id, accountId: accountId, vault: vault) else { continue }
            let isReplyToMe = card.replyTo.flatMap { r in
                index.byId[r.id]?.author.map { Presence.isOwnAuthor($0.id, accountId: accountId, vault: vault) }
            } ?? false
            // Never leak plaintext of private/locked or E2EE spaces into Notification Center.
            if vault.isPrivate || vault.isEncrypted {
                byVault[vault.id, default: []].append((nil, privateMessageBody(for: vault, count: 1), isReplyToMe))
                continue
            }
            let snippet: String
            if card.viewOnce {
                snippet = "View-once message"
            } else {
                let trimmedTitle = card.title.trimmingCharacters(in: .whitespacesAndNewlines)
                let plain = Doc.plainText(card.content).trimmingCharacters(in: .whitespacesAndNewlines)
                snippet = !trimmedTitle.isEmpty ? trimmedTitle : !plain.isEmpty ? plain : (card.type == .todo ? "New todo" : "New message")
            }
            let body = snippet.count > 120 ? String(snippet.prefix(120)) + "…" : snippet
            byVault[vault.id, default: []].append((author.name, body, isReplyToMe))
        }
        for (vaultId, items) in byVault {
            guard let vault = vaultById[vaultId], !items.isEmpty else { continue }
            let anyReply = items.contains { $0.isReplyToMe }
            let allowed = (vault.notify ?? VaultNotify()).shouldNotify(isReplyToMe: anyReply, lastNotifiedAt: lastChatNotifiedAt[vaultId], at: now, defaultMode: notifyDefault)
            guard allowed else { continue }
            let chosen = items.last(where: { $0.isReplyToMe }) ?? items.last!
            let isRedacted = vault.isPrivate || vault.isEncrypted
            let text = isRedacted
                ? privateMessageBody(for: vault, count: items.count)
                : (items.count > 1 ? "\(items.count) new messages" : chosen.body)
            Reminders.notifyMessage(
                vault: vault,
                locked: locked.contains(vault.id),
                sender: (items.count > 1 || isRedacted) ? nil : chosen.sender,
                body: text,
                isReply: !isRedacted && anyReply
            )
            lastChatNotifiedAt[vaultId] = nowMs
        }
    }

    /// What tells one version of a card from another without comparing its whole body.
    private struct CardMark: Equatable {
        let id: String, vaultId: String, updatedAt: Int64, seq: Int64, deleted: Bool, sealed: Bool
        init(_ c: Card) { (id, vaultId, updatedAt, seq, deleted, sealed) = (c.id, c.vaultId, c.updatedAt, c.seq, c.deleted, c.sealed) }
    }
    @ObservationIgnored private var indexed: (marks: [CardMark], locked: Set<String>) = ([], [])
    @ObservationIgnored private var refreshes = 0

    private func setIfChanged<T: Equatable>(_ key: ReferenceWritableKeyPath<AppModel, T>, _ value: T) {
        if self[keyPath: key] != value { self[keyPath: key] = value }
    }

    /// Opens a private vault on this device: its cards show until the app locks again.
    func open(_ vaultId: String) async {
        let epoch = lockEpoch
        let repoRef = repo
        openVaults.insert(vaultId)
        touchVaults()
        // Materialize any E2EE conflict copies that arrived while this vault was locked.
        try? await repoRef.resolvePendingConflicts(for: vaultId)
        guard lockEpoch == epoch, repo === repoRef, openVaults.contains(vaultId) else { return }
        // Edits made before this device knew the vault's key are encrypted and pushed now.
        sync?.schedule(after: 0.2)
        await refresh()
        guard lockEpoch == epoch, repo === repoRef, openVaults.contains(vaultId) else { return }
        decodePhotoPlaces()
        people.onVaultUnlocked(vaultId, model: self)
        // Encrypting it may have stopped partway on this device: what's left is done now.
        Task { [weak self] in
            guard let self, self.lockEpoch == epoch, self.repo === repoRef, self.openVaults.contains(vaultId) else { return }
            _ = await VaultEncryption(model: self).finishEncrypting(vaultId)
        }
    }

    private func clearPrivateUiState(lockedIds: Set<String>, singleVaultId: String? = nil) {
        guard !lockedIds.isEmpty else { return }
        LiveLocationTracker.shared.stopForVaults(lockedIds)
        for vid in lockedIds {
            spaceMembersByVault.removeValue(forKey: vid)
            spaceEventsByVault.removeValue(forKey: vid)
            presence.clearVault(vid)
        }
        Attachments.shared.forgetThumbnails()
        Attachments.shared.forgetTempFiles()
        BubbleMemo.clear()
        Drafts.shared.clearMemory()
        Feedback.shared.onLock()
        LinkPreviews.shared.clearMemory()
        FeedCommentSummaries.shared.clear()
        FeedPttComments.shared.clear()
        KeptFeedFilters.shared.clear()
        PhotoShapes.shared.clearPrivate()
        looks.forget()
        FeedSignalsStore.shared.resetSession()
        FeedAutoSummarizeStore.shared.purgeLockedVaults(lockedIds)
        FeedInteractionsStore.shared.purgeLockedVaults(lockedIds) { [index] id in
            index.byId[id]?.vaultId ?? index.lockedCards[id]
        }
        FeedDigestCacheStore.shared.clearMemoryOnLock(accountId: accountId, lockedVaultIds: lockedIds) { [index] id in
            index.byId[id]?.vaultId ?? index.lockedCards[id]
        }
        FeedPassStore.shared.clearMemory()
        Reminders.clearDeliveredForVaults(lockedIds)
        Reminders.reschedule(
            index,
            vaults: vaults,
            locked: lockedVaults,
            entryReminders: entryReminders.reminders,
            entryRemindersLoaded: entryReminders.loaded,
            clockOffsetMs: entryReminders.clockOffsetMs,
            accountId: accountId
        )
        Task {
            await PttCommentThumbLoader.shared.clearCache()
            await ShortMediaCache.shared.clear()
        }
        Translations.shared.forgetVaults(lockedIds) { [index] id in
            let vid = index.byId[id]?.vaultId ?? index.lockedCards[id]
            return vid.map { lockedIds.contains($0) } ?? false
        }
        if let vid = VoicePlayback.shared.item?.vaultId, lockedIds.contains(vid) { VoicePlayback.shared.stop() }
        setCopyOffer(nil)
        searchTask?.cancel()
        searchedVersion = -1
        readySearch = nil
        lastSearch = nil
        forgetPhotoText()
        if let singleVaultId {
            people.onVaultLocked(singleVaultId)
        } else {
            people.onLockAll()
        }
        forgetPhotoCardIndex()
        decodePhotoPlaces()
        openWindows.removeAll { $0.value == nil }
        for entry in openWindows {
            entry.value?.scrubLockedVaults(lockedIds, model: self)
        }
        calls.onVaultsLocked(lockedIds, model: self)
    }

    /// Synchronously removes cards belonging to newly locked vaults from in-memory `cards` and `index` so neither
    /// cross-space views nor iOS App Switcher snapshots can render decrypted plaintext while async lock scrub finishes.
    private func stripLockedCardsSynchronously(_ lockedIds: Set<String>) {
        guard !lockedIds.isEmpty else { return }
        let hadAny = cards.contains { lockedIds.contains($0.vaultId) }
        guard hadAny else { return }
        cards = cards.filter { !lockedIds.contains($0.vaultId) }
        let locked = lockedVaults.union(lockedIds)
        index = CardIndex(cards, locked: locked)
        indexed = (cards.map(CardMark.init), locked)
    }

    private func lockSet(_ toLock: Set<String>) {
        guard !toLock.isEmpty else { return }
        runBeforeLockFlushes()
        lockEpoch &+= 1
        refreshes += 1
        let epoch = lockEpoch
        openVaults.subtract(toLock)
        scrubbingLocks += 1
        scrubbingLock = true
        let repoRef = repo
        let keyVersions: [(String, UInt64)] = toLock.compactMap { id in
            let v = repoRef.keyring.keyVersion(id)
            return v > 0 ? (id, v) : nil
        }
        let pendingWrites = Array(inflightWrites.values)
        clearPrivateUiState(lockedIds: toLock, singleVaultId: toLock.count == 1 ? toLock.first : nil)
        stripLockedCardsSynchronously(toLock)
        Task { [weak self] in
            defer {
                if let self {
                    self.scrubbingLocks = max(0, self.scrubbingLocks - 1)
                    if self.scrubbingLocks == 0 { self.scrubbingLock = false }
                }
            }
            for task in pendingWrites { await task.value }
            await repoRef.settled()
            for (id, version) in keyVersions {
                repoRef.keyring.forgetIfUnchanged(id, version: version)
            }
            if let self, self.lockEpoch == epoch {
                await repoRef.purgeDecryptedCache(for: toLock)
            } else {
                let stillLocked = toLock.filter { repoRef.keyring.key($0) == nil }
                if !stillLocked.isEmpty { await repoRef.purgeDecryptedCache(for: stillLocked) }
            }
            await self?.refresh()
        }
    }

    /// Locks one private vault again and forgets its key and transient decrypted state.
    func lock(_ vaultId: String) {
        guard openVaults.contains(vaultId) || repo.keyring.key(vaultId) != nil else { return }
        lockSet([vaultId])
    }

    /// Locks every open private vault other than `keepVaultId` (or all when `keepVaultId` is nil).
    func lockExcept(_ keepVaultId: String?) {
        guard let keepVaultId else {
            lockAll()
            return
        }
        lockSet(openVaults.filter { $0 != keepVaultId })
    }

    /// Locks the closed entry's vault if it was unlocked inside an EntrySheet over another space or cross-space view.
    func handleEntrySheetClosed(_ closedEntryId: String, nextEntryId: String?, on page: Page) {
        guard DisplayPrefs.shared.lockOnSpaceLeave, !openVaults.isEmpty else { return }
        let oldVault = index.byId[closedEntryId]?.vaultId ?? index.lockedCards[closedEntryId]
        let nextVault = nextEntryId.flatMap { index.byId[$0]?.vaultId ?? index.lockedCards[$0] }
        if let oldVault, oldVault != page.spaceVaultId, oldVault != nextVault {
            lock(oldVault)
        }
    }

    /// Enforces "Lock after: Leaving the space" when switching pages, tabs, or windows.
    func handleFocusTransition(from oldPage: Page?, to newPage: Page?) {
        guard !openVaults.isEmpty else { return }
        switch spaceFocusLockDecision(oldPage: oldPage, nextPage: newPage, lockOnSpaceLeave: DisplayPrefs.shared.lockOnSpaceLeave) {
        case .none: break
        case .lockAll: lockAll()
        case .lockExcept(let keep): lockExcept(keep)
        }
    }

    /// Applies a change to `DisplayPrefs.shared.lockAfter`, immediately locking unfocused spaces when set to "Leaving the space".
    func onLockAfterChanged() {
        touchVaults()
        if DisplayPrefs.shared.lockOnSpaceLeave {
            lockExcept(activeWindow?.page.spaceVaultId)
        }
    }

    /// Locks every private vault again and forgets their keys and transient decrypted state.
    func lockAll() {
        idleLock?.cancel()
        idleLock = nil
        lockEpoch &+= 1
        let hadOpen = openVaults
        let keyIds = repo.keyring.keyIds()
        if !hadOpen.isEmpty || !keyIds.isEmpty {
            refreshes += 1
            runBeforeLockFlushes()
        }
        let epoch = lockEpoch
        openVaults = []
        let repoRef = repo
        let keyVersions: [(String, UInt64)] = keyIds.compactMap { id in
            let v = repoRef.keyring.keyVersion(id)
            return v > 0 ? (id, v) : nil
        }
        let pendingWrites = Array(inflightWrites.values)
        if !hadOpen.isEmpty {
            clearPrivateUiState(lockedIds: hadOpen)
            stripLockedCardsSynchronously(hadOpen)
        }
        if !keyVersions.isEmpty || !hadOpen.isEmpty {
            scrubbingLocks += 1
            scrubbingLock = true
            Task { [weak self] in
                defer {
                    if let self {
                        self.scrubbingLocks = max(0, self.scrubbingLocks - 1)
                        if self.scrubbingLocks == 0 { self.scrubbingLock = false }
                    }
                }
                for task in pendingWrites { await task.value }
                await repoRef.settled()
                for (id, version) in keyVersions {
                    repoRef.keyring.forgetIfUnchanged(id, version: version)
                }
                if let self, self.lockEpoch == epoch {
                    await repoRef.purgeDecryptedCache()
                } else {
                    let stillLocked = Set(keyVersions.map(\.0)).filter { repoRef.keyring.key($0) == nil }
                    if !stillLocked.isEmpty { await repoRef.purgeDecryptedCache(for: stillLocked) }
                }
                if !hadOpen.isEmpty {
                    await self?.refresh()
                }
            }
        }
    }

    /// Vaults with a PIN that this device hasn't opened. Their cards never reach a screen.
    /// The vaults the app shows: a hidden one stays out until its PIN is entered.
    var shownVaults: [Vault] { vaults.filter { !$0.hidden || openVaults.contains($0.id) } }

    var lockedVaults: Set<String> {
        Set(vaults.filter { $0.isPrivate && !openVaults.contains($0.id) }.map(\.id))
    }

    /// Opens a timed AI session on an owned space (`access`), adds `minutes` to the running one (`extend`), or ends it
    /// (nil `access`), and says how it went. Whether it went through.
    @discardableResult
    func setAiSession(_ vaultId: String, access: Vault.AIAccess?, minutes: Int = 5, extend: Bool = false) async -> Bool {
        let server: Vault
        do {
            if let access {
                server = try await api.startAiSession(vaultId, access: access, minutes: minutes, extend: extend)
            } else {
                server = try await api.revokeAiSession(vaultId)
            }
        } catch {
            say((error as? APIError) == .offline ? "Connect to the internet to change this." : "Couldn’t change temporary AI access.")
            return false
        }
        await keepAiSession(server)
        if let access {
            say(extend ? "Added \(minutes) min to temporary AI access" : "Temporary AI access (\(access.label)) opened for \(minutes) min")
        } else {
            say("Temporary AI access revoked")
        }
        return true
    }

    /// Keeps only the timed AI session from the server's answer, on disk and on screen, then syncs. A refresh already
    /// reading the vaults is dropped (`refreshes`), and the repository's change note starts a fresh one.
    private func keepAiSession(_ server: Vault) async {
        _ = try? await repo.setAiSessionLocal(server)
        refreshes += 1
        if let idx = vaults.firstIndex(where: { $0.id == server.id }) {
            vaults[idx].ai_temp_access = server.ai_temp_access
            vaults[idx].ai_access_until = server.ai_access_until
        }
        sync?.schedule(after: 0)
    }

    /// Locks a space by hand ("Lock now"), also ending its owner's timed AI session, best effort.
    func lockNow(_ vaultId: String) {
        if vault(vaultId)?.aiSession() != nil {
            Task {
                if let server = try? await api.revokeAiSession(vaultId) { await keepAiSession(server) }
            }
        }
        lock(vaultId)
    }

    func card(_ id: String) -> Card? { index.byId[id] }
    func vault(_ id: String) -> Vault? { vaults.first { $0.id == id } }
    var mainVault: Vault? { vaults.first { $0.isDefault(of: accountId) } ?? vaults.first }
    var diaryVault: Vault? { vaults.first { $0.isDiary(of: accountId) } }
    /// The account's Quick notes, whatever it's called now, or its main space until it has one: where New note and
    /// what's written outside any space go.
    var quickNotesVault: Vault? { vaults.first { $0.isQuickNotes(of: accountId) } ?? mainVault }

    /// Where the journal opens, as no stream mixes every space: the space last open on this device, or Quick notes.
    var homeSpace: String? {
        let last = UserDefaults.standard.string(forKey: AppBuild.kept("lastSpace:\(accountId)"))
        let locked = lockedVaults
        if let last, let open = vaults.first(where: { $0.id == last && !($0.hidden && locked.contains($0.id)) }) { return open.id }
        return quickNotesVault?.id
    }

    /// Makes the account's Quick notes when it hasn't one, as the web's `useQuickNotes`: the server makes it at sign-in,
    /// and for an account from before it, here once a sync has said which spaces it has. Its ID comes from the account,
    /// so the server or another device making it too makes the same one; a space can't be deleted, so it's made once.
    func ensureQuickNotes() {
        guard !askedQuickNotes, let sync, sync.lastSyncedAt != nil, !vaults.isEmpty, !vaults.contains(where: { $0.isQuickNotes(of: accountId) }) else { return }
        askedQuickNotes = true
        let owner = accountId
        Task {
            _ = try? await repo.createVaultLocal(ownerId: owner, changes: VaultChanges(id: Vault.quickNotesId(of: owner), name: "Quick notes"))
            sync.schedule(after: 0)
        }
    }

    /// Archives done todos left unchanged as long as their space's `archiveDoneDays` setting says, as one undoable
    /// action marked "Archived automatically" in History. Runs only after the first sync so remote edits arrive first.
    @ObservationIgnored private var pruningExpired = false
    @ObservationIgnored private var inFlightExpired: Set<String> = []

    /// Scrubs plaintext/attachments/location on a disappearing or view-once card before deleting so it cannot be restored from Trash.
    func scrubAndDeleteCard(_ cardId: String) {
        LiveLocationTracker.shared.stop(cardId: cardId, model: self)
        let repoRef = repo
        Task {
            _ = try? await repoRef.update(cardId, auto: true, undoable: false) { c in
                c.title = ""
                c.content = Doc.empty
                c.morePages = []
                c.location = nil
                c.liveLocation = nil
                c.payload.removeValue(forKey: "preview")
                c.payload.removeValue(forKey: "media")
                c.payload.removeValue(forKey: "replyTo")
                c.payload.removeValue(forKey: "sentTranslation")
                c.deleted = true
            }
            try? await repoRef.purgeChanges(for: [cardId])
            await self.refresh()
            self.sync?.schedule(after: 0.2)
        }
    }

    /// Scrubs and soft-deletes expired disappearing entries (both per-entry `expiresAt` and vault `autoDeleteSeconds`).
    func pruneExpiredDisappearingIfDue() {
        guard !pruningExpired, loaded else { return }
        let now = Repository.milliseconds()
        let locked = lockedVaults
        let vaultById = Dictionary(uniqueKeysWithValues: vaults.map { ($0.id, $0) })
        let due = index.live.filter { c in
            !inFlightExpired.contains(c.id) &&
                !locked.contains(c.vaultId) &&
                c.isEntry &&
                !c.deleted &&
                c.isExpired(chat: vaultById[c.vaultId]?.chat, now: now) &&
                canManage(c)
        }
        guard !due.isEmpty else { return }
        pruningExpired = true
        let ids = due.map(\.id)
        for id in ids { inFlightExpired.insert(id) }
        let repoRef = repo
        Task {
            defer {
                for id in ids { self.inFlightExpired.remove(id) }
                self.pruningExpired = false
            }
            for id in ids {
                _ = try? await repoRef.update(id, auto: true, undoable: false) { c in
                    c.title = ""
                    c.content = Doc.empty
                    c.morePages = []
                    c.location = nil
                    c.liveLocation = nil
                    c.payload.removeValue(forKey: "preview")
                    c.payload.removeValue(forKey: "media")
                    c.payload.removeValue(forKey: "replyTo")
                    c.payload.removeValue(forKey: "sentTranslation")
                    c.deleted = true
                }
            }
            try? await repoRef.purgeChanges(for: Set(ids))
            await self.refresh()
            self.sync?.schedule(after: 0.4)
        }
    }

    func autoArchiveIfDue() {
        guard !autoArchiving, loaded, let sync, sync.lastSyncedAt != nil else { return }
        let due = AutoArchive.doneTodosToArchive(todos: index.todos, vaults: vaults, locked: lockedVaults, now: Repository.milliseconds())
        guard !due.isEmpty else { return }
        autoArchiving = true
        let ids = due.map(\.id)
        let repoRef = repo
        let group = repoRef.action()
        Task {
            defer { self.autoArchiving = false }
            var archived = 0
            for id in ids {
                if (try? await repoRef.update(id, group: group, auto: true) { $0.archived = true }) != nil {
                    archived += 1
                }
            }
            if archived > 0 {
                self.say(archived == 1 ? "Archived 1 done todo" : "Archived \(archived) done todos", undoable: true)
            }
        }
    }

    /// Whether this account may change the card: its role in the card's vault, or the share that reached it, and not
    /// set to view only.
    func canEdit(_ card: Card) -> Bool {
        if viewOnly || card.viewOnly || card.isService { return false }
        return canWrite(card)
    }

    /// Whether this account could change it, view only aside: who may turn the card's view only on and off.
    func canWrite(_ card: Card) -> Bool {
        if card.isService { return false }
        if let vault = vault(card.vaultId) { return vault.canPost }
        return shared.first { $0.card_id == card.id }?.role == .edit
    }

    /// Whether this account may restore `card` from Trash (service lines check `canManage`, since no one can write them).
    func canRestore(_ card: Card) -> Bool {
        card.isService ? canManage(card) : canWrite(card)
    }

    /// Whether this account may pin or unpin the entry inside its vault.
    func canPin(_ card: Card) -> Bool {
        guard !viewOnly, !card.viewOnly, !card.isService, let vault = vault(card.vaultId) else { return false }
        return vault.canPin
    }

    /// Whether this account may comment on the card, as the web's `useCanComment`: once it's on the server, in a vault
    /// with other people in it, or shared with this account to comment or edit.
    func canComment(_ card: Card) -> Bool {
        guard card.seq > 0, !card.isService else { return false }
        if let vault = vault(card.vaultId) { return (vault.members ?? 1) > 1 }
        guard let share = shared.first(where: { $0.card_id == card.id }) else { return false }
        return share.role != .view
    }

    /// Trash it or move it to another vault: members of its vault only.
    func canManage(_ card: Card) -> Bool {
        guard !viewOnly, !card.viewOnly, let vault = vault(card.vaultId) else { return false }
        return vault.role != .viewer
    }

    func title(of id: String, fallback: String) -> String { index.linkTitle(id, fallback: fallback) }

    struct VisibleVaultDisplay: Identifiable, Equatable, Hashable {
        let id: String
        let name: String
        let showLock: Bool
    }

    /// Display metadata for a vault across cross-space surfaces: omits hidden locked vaults and masks locked disguised vaults.
    func visibleVaultDisplay(_ id: String) -> VisibleVaultDisplay? {
        guard let v = vault(id) else { return nil }
        let isLocked = lockedVaults.contains(id)
        if v.hidden && isLocked { return nil }
        if isLocked {
            let resolved = v.resolveLockedDisplay(locked: true)
            return VisibleVaultDisplay(id: id, name: resolved.name, showLock: resolved.showLockIcon)
        }
        return VisibleVaultDisplay(id: id, name: v.name, showLock: v.isPrivate)
    }

    /// The names of the vaults an entry is in: its own, then those it's shared into (omitting hidden locked vaults and masking locked disguised ones).
    func vaultNames(_ card: Card) -> [String] {
        ([card.vaultId] + (sharedInto[card.id] ?? [])).compactMap { visibleVaultDisplay($0)?.name }
    }

    var saveContext: SaveContext {
        SaveContext(accountId: accountId, vaults: vaults, locked: lockedVaults, index: index, sharedInto: sharedInto)
    }

    // MARK: Changes

    func perform(_ work: @escaping @Sendable (Repository) async throws -> Void) {
        let id = UUID()
        let repoRef = repo
        let task = Task { [weak self] in
            defer { self?.inflightWrites.removeValue(forKey: id) }
            do { try await work(repoRef) } catch is CancellationError {} catch {
                guard let self else { return }
                print("Change failed: \(error)")
                Trail.shared.note("error", "A change failed: \(Trail.plainError(error))")
                self.toast = Toast(message: "Something couldn't be saved. Try again, and download a backup if it keeps happening.", undo: false, action: .init(name: "Report") { Feedback.shared.here(self) })
            }
        }
        inflightWrites[id] = task
    }

    /// Changes one card, as an action of its own; `typed` folds it into the typing just before, as typing is logged.
    func update(_ id: String, typed: Bool = false, _ change: @escaping @Sendable (inout Card) -> Void) {
        perform { _ = try await $0.update(id, typed: typed, change) }
    }

    /// Changes one card's text/content and propagates genuine text changes to Telegram if linked.
    func updateText(_ id: String, typed: Bool = false, _ change: @escaping @Sendable (inout Card) -> Void) {
        let before = card(id)
        perform { repo in
            if let after = try await repo.update(id, typed: typed, change) {
                await MainActor.run {
                    self.telegram.syncLocalEdit(before: before, after: after, model: self)
                }
            }
        }
    }

    /// Does `work` to each entry as one action to undo (it's given the repository, the entry and the action), then
    /// says `done` with an Undo.
    func performEach(_ ids: [String], say done: String, _ work: @escaping @Sendable (Repository, String, String) async throws -> Void) {
        let group = repo.action()
        perform { repo in for id in ids { try await work(repo, id, group) } }
        say(done, undoable: true)
    }

    /// Shows a toast, with Undo when `undoable`, which takes back the last action.
    func say(_ message: String, undoable: Bool = false) {
        toast = Toast(message: message, undo: undoable)
    }

    func toggleMediaFavorite(cardId: String, mediaId: String, on: Bool) {
        setMediaFavorites([(cardId, mediaId)], on: on)
    }

    func setMediaFavorites(_ targets: [(cardId: String, mediaId: String)], on: Bool) {
        guard !targets.isEmpty else { return }
        let grouped = Dictionary(grouping: targets, by: \.cardId)
        let group = repo.action()
        perform { repo in
            for (cardId, items) in grouped {
                _ = try await repo.update(cardId, group: group) { c in
                    for item in items {
                        MediaPatch.apply(to: &c, mediaId: item.mediaId, patch: ["favorite": on ? .bool(true) : nil])
                    }
                }
            }
        }
        let n = targets.count
        say(n == 1 ? (on ? "Added to favorites" : "Removed from favorites") : (on ? "Added \(n) to favorites" : "Removed \(n) from favorites"), undoable: true)
    }

    func saveMediaCaption(cardId: String, mediaId: String, caption: String) {
        guard let card = card(cardId), canEdit(card) else { return }
        let next = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        guard next != MediaEntry.photoCaption(in: card, mediaId: mediaId) else { return }
        if MediaEntry.isPureMedia(card) {
            guard let content = MediaEntry.withMediaCaption(card, caption: next) else { return }
            updateText(cardId) { $0.content = content }
        } else {
            update(cardId) { c in
                MediaPatch.apply(to: &c, mediaId: mediaId, patch: ["alt": next.isEmpty ? nil : .string(next)])
            }
        }
        say(next.isEmpty ? "Caption removed" : "Caption saved", undoable: true)
    }

    func saveMediaTaken(cardId: String, mediaId: String, taken: String?) {
        guard let card = card(cardId), canEdit(card) else { return }
        update(cardId) { c in
            MediaPatch.apply(to: &c, mediaId: mediaId, patch: ["taken": taken.map(JSONValue.string)])
        }
        say(taken == nil ? "Date removed" : "Date saved", undoable: true)
    }

    func savePhotoEdit(cardId: String, mediaId: String, edit: PhotoEdit, renderedData: Data, width: Double, height: Double) async {
        guard let card = card(cardId), canEdit(card) else { return }
        guard let editJson = edit.json else {
            revertPhotoEdit(cardId: cardId, mediaId: mediaId)
            return
        }
        let editedId = UUID().uuidString.lowercased()
        do {
            try await Attachments.shared.keepRawAttachment(renderedData, id: editedId, name: nil, mime: "image/jpeg", vaultId: card.vaultId, model: self, seal: nil)
        } catch {
            say(error.localizedDescription)
            return
        }
        var patch: [String: JSONValue?] = ["edit": editJson, "edited": .string(editedId), "width": .double(width), "height": .double(height)]
        if let base = baseSize(card, mediaId) {
            patch["baseWidth"] = .int(Int64(base.width))
            patch["baseHeight"] = .int(Int64(base.height))
        }
        let finalPatch = patch
        update(cardId) { c in
            MediaPatch.apply(to: &c, mediaId: mediaId, patch: finalPatch)
        }
        say("Edit saved", undoable: true)
    }

    /// A photo's size before any edit: what was kept as it was edited, its own while it isn't, or its original's.
    private func baseSize(_ card: Card, _ mediaId: String) -> (width: Int, height: Int)? {
        guard let facts = Doc.mediaFacts(in: card, id: mediaId) else { return nil }
        if let w = facts.baseWidth, let h = facts.baseHeight { return (w, h) }
        if facts.edited == nil, let w = facts.width, let h = facts.height { return (w, h) }
        if let w = facts.original?.width, let h = facts.original?.height { return (w, h) }
        return nil
    }

    func revertPhotoEdit(cardId: String, mediaId: String) {
        guard let card = card(cardId), canEdit(card) else { return }
        // Not known for a photo edited here before its size was kept: without one, it's laid out by the photo itself.
        let base = baseSize(card, mediaId)
        let size = { (n: Int?) -> JSONValue? in n.map { JSONValue.int(Int64($0)) } }
        let patch: [String: JSONValue?] = ["edit": nil, "edited": nil, "baseWidth": nil, "baseHeight": nil, "width": size(base?.width), "height": size(base?.height)]
        let finalPatch = patch
        update(cardId) { c in
            MediaPatch.apply(to: &c, mediaId: mediaId, patch: finalPatch)
        }
        say("Reverted to original", undoable: true)
    }

    func undo() {
        let locked = lockedVaults
        let priorWrites = Array(inflightWrites.values)
        perform { repo in
            for task in priorWrites { await task.value }
            guard try await repo.undo(locked: locked) > 0 else {
                await MainActor.run { self.say("Nothing to undo") }
                return
            }
            await self.caughtUp()
            await MainActor.run { self.telegram.cancelRestoredDeletions(model: self) }
        }
    }

    func redo() {
        let locked = lockedVaults
        let priorWrites = Array(inflightWrites.values)
        perform { repo in
            for task in priorWrites { await task.value }
            let n = try await repo.redo(locked: locked)
            await MainActor.run { if n == 0 { self.say("Nothing to redo") } }
        }
    }

    /// Ticks a todo or opens it again, saying when a repeating one is due next. On a board by a group with a Done
    /// tag, it moves into Done, or out of it, as dragging it there does.
    func setDone(_ card: Card, _ done: Bool) {
        let id = card.id
        let today = today
        let groups = index.tagGroups.groups
        perform { repo in
            let at = Repository.milliseconds()
            let updated = try await repo.update(id) { c in
                if done {
                    if c.complete(today: today, at: at) == nil { c.tags = Board.tagsForStatus(c.tags, groups: groups, done: true) }
                } else {
                    c.reopen()
                    c.tags = Board.tagsForStatus(c.tags, groups: groups, done: false)
                }
            }
            if done, updated != nil {
                await MainActor.run { self.trackEvent("todo_completed") }
            }
            if done, let updated, updated.repeat != nil, let next = updated.due {
                await MainActor.run { self.say("Next due \(DateKey.relativeDayInSentence(next, today: today))", undoable: true) }
            }
        }
    }

    /// Saves typed text as entries. Returns false when a vault they need is locked, leaving the text to keep.
    func save(_ entries: [Entry], _ opts: SaveOptions) async -> SaveResult {
        guard !viewOnly else {
            say("View only is on. Turn it off to change anything.")
            return .nothing
        }
        let context = saveContext
        var stamped = opts
        let targetVaultId = stamped.vaultId ?? quickNotesVault?.id
        if stamped.author == nil {
            stamped.author = author(forVault: targetVaultId)
        }
        let hasText = entries.contains { e in
            !e.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            !Doc.plainText(e.content).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        if stamped.location == nil, hasText, DisplayPrefs.shared.shouldAddPlace(forVault: targetVaultId) {
            let isPrivateTarget = targetVaultId.flatMap { vault($0) }.map { $0.isEncrypted || $0.isPrivate || $0.hidden } ?? false
            stamped.location = try? await LocationFetcher.shared.fetch(named: !isPrivateTarget)
        }
        do {
            let result = try await repo.save(entries, stamped, in: context)
            if case .saved(let ids, _) = result, !ids.isEmpty {
                trackEvent("entry_created")
            }
            if case .saved(let ids, _) = result, !ids.isEmpty, telegram.isConnected {
                let hasLinkedTelegram = targetVaultId.flatMap { activeTelegramLink(forVault: $0) } != nil
                    || (entries.contains(where: \.diary) && diaryVault.flatMap { activeTelegramLink(forVault: $0.id) } != nil)
                if hasLinkedTelegram {
                    // Wait for the refresh the save's change note starts: one of our own could be overtaken by it and
                    // return before the index has the new cards, and Telegram reads them from the index.
                    await caughtUp()
                    // The note may not have started a refresh yet: read again if any is still missing.
                    if ids.contains(where: { index.byId[$0] == nil }) {
                        await refresh()
                        await caughtUp()
                    }
                    telegram.syncLocalSend(cardIds: ids, model: self)
                }
            }
            return result
        } catch {
            say("Couldn't save: \(error.localizedDescription)")
            return .nothing
        }
    }

    /// Saves one or more pure media items (photo, video, audio, file) as independent pure media entries
    /// sharing a `batch` ID when multiple visual items are sent together, in a single undoable action.
    @discardableResult
    func savePureMedia(
        items: [(kind: String, node: JSONValue, caption: String)],
        vaultId: String?,
        tags: [String] = [],
        replyTo: CardReply? = nil,
        location: CardLocation? = nil,
        toastPrefix: String = "Added",
        silent: Bool = false,
        expiresAt: Int64? = nil,
        viewOnce: Bool = false
    ) async -> [String] {
        guard !viewOnly else {
            say("View only is on. Turn it off to change anything.")
            return []
        }
        guard !items.isEmpty else { return [] }
        let targetVaultId = vaultId ?? quickNotesVault?.id
        let vaultObj = targetVaultId.flatMap { vault($0) }
        let nowMs = Repository.milliseconds()
        let autoDel = vaultObj?.chat?.autoDeleteSeconds.flatMap { $0 > 0 ? nowMs + Int64($0) * 1000 : nil }
        let finalExp: Int64? = switch (expiresAt, autoDel) {
        case let (a?, b?): min(a, b)
        case let (a?, nil): a
        case let (nil, b?): b
        case (nil, nil): nil
        }
        let visualCount = items.filter { $0.kind == "photo" || $0.kind == "video" }.count
        let batchId = (visualCount > 1 && !viewOnce) ? UUID().uuidString.lowercased() : nil
        let group = repo.action()
        var ids: [String] = []
        var photos = 0
        var videos = 0
        do {
            for (index, item) in items.enumerated() {
                var blocks: [JSONValue] = [item.node]
                if let para = MediaEntry.captionParagraph(item.caption) {
                    blocks.append(para)
                }
                var extra: [String: JSONValue] = ["media": .string(item.kind)]
                if let batchId, item.kind == "photo" || item.kind == "video" {
                    extra["batch"] = .string(batchId)
                }
                if let a = author(forVault: targetVaultId) {
                    extra["author"] = a.json
                }
                if index == 0, let replyTo {
                    extra["replyTo"] = replyTo.json
                }
                if let location {
                    extra["location"] = location.json
                }
                if silent { extra["silent"] = true }
                if let finalExp { extra["expiresAt"] = .int(finalExp) }
                if viewOnce { extra["viewOnce"] = true }
                let card = try await repo.createNote(
                    title: "",
                    content: ["type": "doc", "content": .array(blocks)],
                    tags: tags,
                    vaultId: targetVaultId,
                    extra: extra,
                    group: group,
                    undoable: !viewOnce
                )
                ids.append(card.id)
                if item.kind == "photo" { photos += 1 }
                else if item.kind == "video" { videos += 1 }
            }
        } catch {
            say("Couldn't save: \(error.localizedDescription)")
        }
        if !ids.isEmpty {
            trackEvent("entry_created")
            let label: String
            if viewOnce { label = "\(toastPrefix) view-once media" }
            else if photos == ids.count { label = "\(toastPrefix) \(ids.count == 1 ? "1 photo" : "\(ids.count) photos")" }
            else if videos == ids.count { label = "\(toastPrefix) \(ids.count == 1 ? "1 video" : "\(ids.count) videos")" }
            else if photos + videos == ids.count { label = "\(toastPrefix) \(ids.count == 1 ? "1 item" : "\(ids.count) items")" }
            else { label = "\(toastPrefix) \(ids.count == 1 ? "1 file" : "\(ids.count) files")" }
            say(label, undoable: !viewOnce)
            await caughtUp()
            activeWindow?.lastSaved = ids.last
            if telegram.isConnected, let targetVaultId, activeTelegramLink(forVault: targetVaultId) != nil {
                if ids.contains(where: { index.byId[$0] == nil }) {
                    await refresh()
                    await caughtUp()
                }
                telegram.syncLocalSend(cardIds: ids, model: self)
            }
        }
        return ids
    }

    /// Downloads a GIF via the server proxy, attaches it with `look = "gif"`, and saves it as a media entry.
    @discardableResult
    func sendGif(
        _ gif: GifItem,
        toVault vaultId: String?,
        tags: [String] = [],
        replyTo: CardReply? = nil,
        silent: Bool = false,
        expiresAt: Int64? = nil,
        viewOnce: Bool = false
    ) async -> Bool {
        guard !viewOnly else {
            say("View only is on.")
            return false
        }
        guard let targetVaultId = vaultId ?? quickNotesVault?.id, account != nil else { return false }
        if lockedVaults.contains(targetVaultId) {
            say("Unlock the space first.")
            return false
        }
        do {
            let fetched = try await api.fetchGifBytes(url: gif.url)
            let isVideo = fetched.mime.hasPrefix("video/")
            let ext: String
            if fetched.mime == "video/mp4" { ext = "mp4" }
            else if fetched.mime == "video/webm" { ext = "webm" }
            else if fetched.mime == "image/webp" { ext = "webp" }
            else { ext = "gif" }
            let baseName = gif.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "gif" : gif.title
            let rawNode: JSONValue
            if isVideo {
                rawNode = try await Attachments.shared.addFile(
                    fetched.data,
                    name: "\(baseName).\(ext)",
                    mime: fetched.mime,
                    vaultId: targetVaultId,
                    model: self,
                    extra: ["look": .string("gif")]
                )
            } else {
                rawNode = try await Attachments.shared.addPhoto(
                    fetched.data,
                    vaultId: targetVaultId,
                    model: self,
                    fileName: "\(baseName).\(ext)",
                    skipVision: viewOnce
                )
            }
            var node = rawNode
            if var obj = rawNode.objectValue {
                var attrs = obj["attrs"]?.objectValue ?? [:]
                attrs["look"] = .string("gif")
                obj["attrs"] = .object(attrs)
                node = .object(obj)
            }
            let ids = await savePureMedia(
                items: [(isVideo ? "video" : "photo", node, "")],
                vaultId: targetVaultId,
                tags: tags,
                replyTo: replyTo,
                toastPrefix: "Sent",
                silent: silent,
                expiresAt: expiresAt,
                viewOnce: viewOnce
            )
            if !ids.isEmpty {
                await Attachments.shared.tellKept([node], vaultId: targetVaultId, model: self, sent: true)
                return true
            }
            return false
        } catch {
            say(error.localizedDescription)
            return false
        }
    }

    /// A photo node with its `.tgs` animation attached as the live-photo-style `motion` clip.
    private static func withStickerMotion(_ node: JSONValue, motionId: String, size: Int) -> JSONValue {
        var node = node
        var attrs = node["attrs"]?.objectValue ?? [:]
        attrs["motion"] = ["id": .string(motionId), "mime": .string(StickerFile.animationMime), "size": .int(Int64(size))]
        node["attrs"] = .object(attrs)
        return node
    }

    /// A media node marked to show as a sticker, with its emoji and the key favorites and recents match it by.
    private static func stampedSticker(_ node: JSONValue, emoji: String?, key: String) -> JSONValue {
        var node = node
        var attrs = node["attrs"]?.objectValue ?? [:]
        attrs["look"] = .string(MediaLook.sticker.rawValue)
        if let emoji, !emoji.isEmpty { attrs["emoji"] = .string(emoji) }
        attrs["stickerKey"] = .string(key)
        node["attrs"] = .object(attrs)
        return node
    }

    /// Sends a saved/recent sticker as a pure sticker entry into `vaultId`, copying/sealing its attachment(s).
    @discardableResult
    func sendSticker(_ sticker: Stickers.FavoriteSticker, toVault vaultId: String?, replyTo: CardReply? = nil) async -> Bool {
        guard !viewOnly else {
            say("View only is on. Turn it off to change anything.")
            return false
        }
        let targetVaultId = vaultId ?? quickNotesVault?.id ?? ""
        guard !targetVaultId.isEmpty else { return false }
        if sticker.isTelegram {
            let allowed = stickers.telegramStickersEverywhere || isTelegramSpace(targetVaultId)
            guard allowed else {
                say("Telegram stickers are only allowed in linked Telegram chats (enable in Settings → Stickers).")
                return false
            }
        }

        do {
            var node: JSONValue
            let kind: String
            if sticker.isVideo == true {
                guard let data = await Attachments.shared.data(sticker.id, model: self) else {
                    say("Couldn’t load sticker.")
                    return false
                }
                node = try await Attachments.shared.addVideo(data, name: "sticker.webm", mime: "video/webm", vaultId: targetVaultId, model: self, skipVision: true)
                kind = "video"
            } else if let mid = sticker.motionId, mid == sticker.id {
                guard let data = await Attachments.shared.data(mid, model: self) else {
                    say("Couldn’t load sticker.")
                    return false
                }
                node = try await Attachments.shared.addFile(data, name: "sticker.tgs", mime: StickerFile.animationMime, vaultId: targetVaultId, model: self)
                kind = "photo"
            } else {
                guard let data = await Attachments.shared.data(sticker.id, model: self) else {
                    say("Couldn’t load sticker.")
                    return false
                }
                node = try await Attachments.shared.addPhoto(data, vaultId: targetVaultId, model: self, fileName: "sticker.png", keepOriginal: false, skipVision: true)
                if let mid = sticker.motionId, let tgsData = await Attachments.shared.data(mid, model: self) {
                    let tgsNode = try await Attachments.shared.addFile(tgsData, name: "sticker.tgs", mime: StickerFile.animationMime, vaultId: targetVaultId, model: self)
                    if let tgsId = tgsNode["attrs"]?["id"]?.stringValue {
                        node = Self.withStickerMotion(node, motionId: tgsId, size: tgsData.count)
                    }
                }
                kind = "photo"
            }
            node = Self.stampedSticker(node, emoji: sticker.emoji, key: sticker.sourceId ?? sticker.id)

            let ids = await savePureMedia(items: [(kind, node, "")], vaultId: targetVaultId, replyTo: replyTo, toastPrefix: "Sent")
            if !ids.isEmpty { trackEvent("sticker_sent") }
            return !ids.isEmpty
        } catch {
            say("Couldn’t send sticker: \(error.localizedDescription)")
            return false
        }
    }

    /// Downloads a Telegram pack sticker and sends it as a pure sticker entry into `vaultId`.
    @discardableResult
    func sendTelegramSticker(
        _ doc: TelegramMtProtoClient.TelegramStickerDoc,
        toVault vaultId: String?,
        replyTo: CardReply? = nil
    ) async -> Bool {
        guard !viewOnly else {
            say("View only is on. Turn it off to change anything.")
            return false
        }
        let targetVaultId = vaultId ?? quickNotesVault?.id ?? ""
        guard !targetVaultId.isEmpty else { return false }
        let allowed = stickers.telegramStickersEverywhere || isTelegramSpace(targetVaultId)
        guard allowed else {
            say("Telegram stickers are only allowed in linked Telegram chats (enable in Settings → Stickers).")
            return false
        }
        guard let bytes = await stickers.telegramStickerFull(doc, telegram: telegram) else {
            say("Couldn’t download Telegram sticker.")
            return false
        }
        do {
            var node: JSONValue
            let kind: String
            if doc.isVideo {
                node = try await Attachments.shared.addVideo(bytes, name: "sticker.webm", mime: doc.mimeType, vaultId: targetVaultId, model: self, skipVision: true)
                if node["attrs"]?["poster"] == nil,
                   let videoId = node["attrs"]?["id"]?.stringValue,
                   let thumb = await stickers.telegramStickerThumb(doc, telegram: telegram),
                   let still = try? await Attachments.shared.addPhoto(thumb, vaultId: targetVaultId, model: self, id: Doc.posterId(videoId), keepOriginal: false, skipVision: true),
                   let posterId = still["attrs"]?["id"]?.stringValue {
                    var attrs = node["attrs"]?.objectValue ?? [:]
                    attrs["poster"] = .string(posterId)
                    node["attrs"] = .object(attrs)
                }
                kind = "video"
            } else if doc.isAnimated {
                if let thumb = await stickers.telegramStickerThumb(doc, telegram: telegram) {
                    node = try await Attachments.shared.addPhoto(thumb, vaultId: targetVaultId, model: self, fileName: "sticker.webp", keepOriginal: false, skipVision: true)
                    let tgsNode = try await Attachments.shared.addFile(bytes, name: "sticker.tgs", mime: StickerFile.animationMime, vaultId: targetVaultId, model: self)
                    if let tgsId = tgsNode["attrs"]?["id"]?.stringValue {
                        node = Self.withStickerMotion(node, motionId: tgsId, size: bytes.count)
                    }
                } else {
                    node = try await Attachments.shared.addFile(bytes, name: "sticker.tgs", mime: StickerFile.animationMime, vaultId: targetVaultId, model: self)
                }
                kind = "photo"
            } else {
                node = try await Attachments.shared.addPhoto(bytes, vaultId: targetVaultId, model: self, fileName: "sticker.webp", keepOriginal: false, skipVision: true)
                kind = "photo"
            }
            node = Self.stampedSticker(node, emoji: doc.emoji, key: "tg:\(doc.id)")

            let ids = await savePureMedia(items: [(kind, node, "")], vaultId: targetVaultId, replyTo: replyTo, toastPrefix: "Sent")
            if !ids.isEmpty { trackEvent("sticker_sent") }
            return !ids.isEmpty
        } catch {
            say("Couldn’t send sticker: \(error.localizedDescription)")
            return false
        }
    }

    /// Picks an owned, unlocked, writable non-feed (preferring unencrypted) vault for storing reusable Favorites/Collections sticker assets.
    private func reusableStickerVaultId() -> String? {
        if let qn = quickNotesVault, !qn.isEncrypted, isWriteOrImportTarget(qn, lockedVaults: lockedVaults) { return qn.id }
        if let plain = vaults.first(where: { $0.isOwner && !$0.isEncrypted && isWriteOrImportTarget($0, lockedVaults: lockedVaults) }) {
            return plain.id
        }
        return vaults.first(where: { $0.isOwner && isWriteOrImportTarget($0, lockedVaults: lockedVaults) })?.id
    }

    /// Backs up a starred/collected Telegram sticker once as a Google Drive attachment in the user's reusable vault,
    /// upgrading matching Favorites & Collections entries in-place so devices without Telegram can display and send it.
    func backupTelegramStickerToDrive(_ doc: TelegramMtProtoClient.TelegramStickerDoc) {
        guard !accountId.isEmpty else { return }
        let acct = accountId
        let sourceId = "tg:\(doc.id)"
        // Reuse an existing Drive-backed copy from Favorites or Collections before uploading a duplicate to Drive.
        let existingBacked = stickers.favorites.first(where: { $0.driveBacked == true && ($0.sourceId == sourceId || $0.id == sourceId) })
            ?? stickers.collections.lazy.flatMap(\.stickers).first(where: { $0.driveBacked == true && ($0.sourceId == sourceId || $0.id == sourceId) })
        if let existingBacked {
            stickers.upgradeBackedTelegramSticker(sourceId: sourceId, backed: existingBacked)
            return
        }
        guard let targetVaultId = reusableStickerVaultId() else { return }
        let dedupKey = "\(acct):\(sourceId)"
        guard inFlightStickerBackups.insert(dedupKey).inserted else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.inFlightStickerBackups.remove(dedupKey) }
            guard let bytes = await self.stickers.telegramStickerFull(doc, telegram: self.telegram) else { return }
            do {
                let backed: Stickers.FavoriteSticker
                if doc.isVideo {
                    let node = try await Attachments.shared.addVideo(bytes, name: "sticker.webm", mime: doc.mimeType, vaultId: targetVaultId, model: self, skipVision: true)
                    guard let videoId = node["attrs"]?["id"]?.stringValue, !videoId.isEmpty else { return }
                    var posterId = node["attrs"]?["poster"]?.stringValue
                    if posterId == nil,
                       let thumb = await self.stickers.telegramStickerThumb(doc, telegram: self.telegram),
                       let still = try? await Attachments.shared.addPhoto(thumb, vaultId: targetVaultId, model: self, id: Doc.posterId(videoId), keepOriginal: false, skipVision: true) {
                        posterId = still["attrs"]?["id"]?.stringValue
                    }
                    backed = Stickers.FavoriteSticker(id: videoId, sourceId: sourceId, isVideo: true, poster: posterId, driveBacked: true)
                } else if doc.isAnimated {
                    if let thumb = await self.stickers.telegramStickerThumb(doc, telegram: self.telegram) {
                        let stillNode = try await Attachments.shared.addPhoto(thumb, vaultId: targetVaultId, model: self, fileName: "sticker.webp", keepOriginal: false, skipVision: true)
                        let tgsNode = try await Attachments.shared.addFile(bytes, name: "sticker.tgs", mime: StickerFile.animationMime, vaultId: targetVaultId, model: self)
                        guard let stillId = stillNode["attrs"]?["id"]?.stringValue, !stillId.isEmpty else { return }
                        let tgsId = tgsNode["attrs"]?["id"]?.stringValue
                        backed = Stickers.FavoriteSticker(id: stillId, sourceId: sourceId, motionId: tgsId, driveBacked: true)
                    } else {
                        let tgsNode = try await Attachments.shared.addFile(bytes, name: "sticker.tgs", mime: StickerFile.animationMime, vaultId: targetVaultId, model: self)
                        guard let tgsId = tgsNode["attrs"]?["id"]?.stringValue, !tgsId.isEmpty else { return }
                        backed = Stickers.FavoriteSticker(id: tgsId, sourceId: sourceId, motionId: tgsId, driveBacked: true)
                    }
                } else {
                    let photoNode = try await Attachments.shared.addPhoto(bytes, vaultId: targetVaultId, model: self, fileName: "sticker.webp", keepOriginal: false, skipVision: true)
                    guard let photoId = photoNode["attrs"]?["id"]?.stringValue, !photoId.isEmpty else { return }
                    backed = Stickers.FavoriteSticker(id: photoId, sourceId: sourceId, driveBacked: true)
                }
                guard self.accountId == acct else { return }
                self.stickers.upgradeBackedTelegramSticker(sourceId: sourceId, backed: backed)
            } catch {
                // Best-effort background backup; sticker remains usable via live Telegram until backed up.
            }
        }
    }

    /// Saves a newly created transparent PNG sticker from Photo-to-Sticker Maker, updates Favorites/Collection/label,
    /// and optionally sends it into `vaultId`.
    @discardableResult
    func sendCreatedSticker(
        pngData: Data,
        width: Int,
        height: Int,
        emoji: String,
        label: String,
        collectionId: String?,
        saveToFavorites: Bool,
        toVault vaultId: String?,
        replyTo: CardReply? = nil
    ) async -> Bool {
        let sendingToVault = (vaultId?.isEmpty == false) ? vaultId : nil
        if sendingToVault != nil && viewOnly {
            say("View only is on. Turn it off to change anything.")
            return false
        }
        let wantsSaved = saveToFavorites || (collectionId?.isEmpty == false)
        let targetVault = sendingToVault.flatMap { vault($0) }
        let needsSeparateReusableCopy = wantsSaved && sendingToVault != nil && targetVault?.isEncrypted == true
        let reusableVaultId = reusableStickerVaultId()
        let primaryStorageVaultId = sendingToVault ?? reusableVaultId ?? ""
        guard !primaryStorageVaultId.isEmpty else {
            say("No unlocked writable space available to store this sticker.")
            return false
        }
        do {
            var node = try await Attachments.shared.addPhoto(pngData, vaultId: primaryStorageVaultId, model: self, fileName: "sticker.png", keepOriginal: false, skipVision: true)
            guard let attachId = node["attrs"]?["id"]?.stringValue else { return false }

            // If sending into an encrypted space AND saving to Favorites/Collections, keep a reusable copy in an
            // unencrypted owned space so the favorite remains readable across devices/spaces even when that space is locked.
            var favAttachId = attachId
            if needsSeparateReusableCopy, let unencVault = reusableVaultId, unencVault != primaryStorageVaultId {
                if let copyNode = try? await Attachments.shared.addPhoto(pngData, vaultId: unencVault, model: self, fileName: "sticker.png", keepOriginal: false, skipVision: true),
                   let copyId = copyNode["attrs"]?["id"]?.stringValue {
                    favAttachId = copyId
                }
            }

            node = Self.stampedSticker(node, emoji: emoji, key: favAttachId)
            var attrs = node["attrs"]?.objectValue ?? [:]
            attrs["width"] = .int(Int64(width))
            attrs["height"] = .int(Int64(height))
            node["attrs"] = .object(attrs)

            let fav = Stickers.FavoriteSticker(
                id: favAttachId,
                sourceId: favAttachId,
                emoji: emoji.isEmpty ? nil : emoji,
                addedAt: Repository.milliseconds()
            )
            if saveToFavorites && !Stickers.isFavorite(stickers.favorites, id: fav.id, sourceId: fav.sourceId) {
                stickers.toggleFavorite(fav)
            }
            if let collectionId, !collectionId.isEmpty {
                _ = stickers.toggleInCollection(collectionId: collectionId, item: fav)
            }
            if !label.isEmpty {
                stickers.setLabel(forKey: fav.labelKey, label: label)
            }

            if let targetVault = sendingToVault {
                let ids = await savePureMedia(items: [("photo", node, "")], vaultId: targetVault, replyTo: replyTo, toastPrefix: "Sent")
                if !ids.isEmpty { trackEvent("sticker_sent") }
                return !ids.isEmpty
            } else {
                say("Sticker saved")
                return true
            }
        } catch {
            say("Couldn’t save sticker: \(error.localizedDescription)")
            return false
        }
    }
}

/// Where the upload queue stands, as the web's `PhotoState`.
struct UploadState: Equatable {
    enum Problem { case needsDrive, notConfigured, offline, signedOut, failed }
    /// Photos and files added here that the server doesn't have yet.
    var waiting = 0
    /// Why they wait, if they're stuck.
    var problem: Problem?
    /// The spaces with some waiting because their owner's Google Drive isn't connected.
    var noDrive: Set<String> = []
}

struct Toast: Equatable, Identifiable {
    /// Something else it offers: its name, and what it does.
    struct Action {
        let name: String
        let run: @MainActor () -> Void
    }

    /// Post-copy style switcher ("Copy as" menu in the toast).
    struct CopyMenu {
        let current: CopyStyle
        let pick: @MainActor (CopyStyle) -> Void
    }

    let id = UUID()
    var message: String
    var undo: Bool
    /// An entry the toast offers to open, as the web's Open on a new note.
    var open: String? = nil
    /// Offers Your data in Settings, where Google Drive is connected.
    var settings = false
    var action: Action?
    /// What it asks: it stays until one is picked or it's dismissed, as the web's sticky ones.
    var choices: [Action] = []
    var copyMenu: CopyMenu? = nil
    var onUndo: (@MainActor () -> Void)? = nil
    /// Replaces the default `model.undo()` when Undo requires async coordination (e.g. cancelling a scheduled card before restoring).
    var customUndo: (@MainActor () -> Void)? = nil
    var duration: TimeInterval? = nil

    static func == (a: Toast, b: Toast) -> Bool { a.id == b.id }
}

/// How a space or list is laid out, matching the web's `LayoutMenu`.
enum SpaceLayout: String, CaseIterable, Hashable {
    case list, board, calendar, timeline, map, photos, links, files

    var label: String {
        switch self {
        case .list: "List"
        case .board: "Board"
        case .calendar: "Calendar"
        case .timeline: "Timeline"
        case .map: "Map"
        case .photos: "Photos"
        case .links: "Links"
        case .files: "Files"
        }
    }

    var icon: String {
        switch self {
        case .list: "list.bullet"
        case .board: "rectangle.split.3x1"
        case .calendar: "calendar"
        case .timeline: "align.horizontal.left"
        case .map: "map"
        case .photos: "photo"
        case .links: "link"
        case .files: "doc"
        }
    }

    var isHeld: Bool { self == .photos || self == .links || self == .files }
}

/// Which secondary place of a space is currently open (ticked in its `⋯` menu).
enum SpacePlace: String, Hashable {
    case archive, trash, history, settings
}

/// What the main column shows.
enum Page: Codable, Hashable, Sendable {
    case journal(StreamFilter)
    case trash(StreamFilter = StreamFilter(across: true))
    case history(StreamFilter = StreamFilter(across: true))
    case calendar(StreamFilter = StreamFilter(type: .todo, across: true))
    case timeline(StreamFilter = StreamFilter(type: .todo, across: true))
    case map(StreamFilter = StreamFilter(across: true))
    case photos(StreamFilter = StreamFilter(across: true))
    case links(StreamFilter = StreamFilter(across: true))
    case files(StreamFilter = StreamFilter(across: true))
    case spaceSettings(String)
    case tags
    case reminders
    case vaults
    case settings

    var filter: StreamFilter? {
        if case .journal(let f) = self { return f }
        return nil
    }

    /// The list of spaces: no stream mixes every space.
    var isList: Bool { filter?.mixesSpaces == true }

    /// Where the page is, apart from how it's narrowed or ordered: a space (including its layouts),
    /// a space's own Archive/Trash/History/Settings, the cross-space Archive, a todo status (Today), a tag,
    /// a day, or the page itself. Going to another place is a step back; a change in one isn't.
    var place: String {
        switch self {
        case .journal(let f):
            if let id = f.vaultId, !f.across { return f.archived ? "space-archive:\(id)" : "space:\(id)" }
            if f.feeds { return "feeds" }
            if f.archived { return "archive" }
            if let status = f.status { return "status:\(status)" }
            if let id = f.tagId { return "tag:\(id)" }
            if let when = f.when { return "when:\(when)" }
            return "journal"
        case .calendar(let f), .timeline(let f), .map(let f), .photos(let f), .links(let f), .files(let f):
            if let id = f.vaultId, !f.across { return "space:\(id)" }
            switch self {
            case .calendar: return "calendar"
            case .timeline: return "timeline"
            case .map: return "map"
            case .photos: return "photos"
            case .links: return "links"
            default: return "files"
            }
        case .trash(let f): return (f.vaultId != nil && !f.across) ? "space-trash:\(f.vaultId!)" : "trash"
        case .history(let f): return (f.vaultId != nil && !f.across) ? "space-history:\(f.vaultId!)" : "history"
        case .spaceSettings(let id): return "space-settings:\(id)"
        case .tags: return "tags"
        case .reminders: return "reminders"
        case .vaults: return "vaults"
        case .settings: return "settings"
        }
    }

    /// A page to go to by name: from the sidebar, the command palette, or `-page` at launch.
    struct Destination {
        let key: String
        let title: String
        let icon: String
        let page: Page
        /// In the sidebar's list of pages; the others are reached from the palette, or (tags, vaults) their own sections.
        var listed = true
    }

    /// Every page with a name, in the sidebar's order.
    static let destinations: [Destination] = [
        // No longer a view of its own (no stream mixes every space): it opens the space last open, or Quick notes.
        .init(key: "journal", title: "Journal", icon: "doc.text", page: .journal(StreamFilter()), listed: false),
        // First of More, as the web's: open todos due by today, across the spaces in the folder picked.
        .init(key: "today", title: "Today", icon: "sun.max", page: .journal(StreamFilter(status: .today))),
        .init(key: "reminders", title: "Reminders", icon: "bell", page: .reminders),
        .init(key: "feeds", title: "Feeds", icon: "newspaper", page: .journal(StreamFilter(sort: .newest, feeds: true, across: true))),
        .init(key: "upcoming", title: "Upcoming", icon: "calendar.badge.clock", page: .journal(StreamFilter(status: .upcoming)), listed: false),
        .init(key: "history", title: "History", icon: "clock.arrow.circlepath", page: .history()),
        .init(key: "calendar", title: "Calendar", icon: "calendar", page: .calendar()),
        .init(key: "timeline", title: "Timeline", icon: "align.horizontal.left", page: .timeline()),
        .init(key: "map", title: "Map", icon: "map", page: .map()),
        .init(key: "photos", title: "Photos", icon: "photo", page: .photos()),
        .init(key: "links", title: "Links", icon: "link", page: .links()),
        .init(key: "files", title: "Files", icon: "doc", page: .files()),
        .init(key: "archive", title: "Archive", icon: "archivebox", page: .journal(StreamFilter(archived: true, across: true))),
        .init(key: "templates", title: "Templates", icon: "doc.on.doc", page: .journal(StreamFilter(template: true)), listed: false),
        .init(key: "trash", title: "Trash", icon: "trash", page: .trash()),
        .init(key: "tags", title: "All tags", icon: "tag", page: .tags, listed: false),
        .init(key: "vaults", title: "Spaces and folders", icon: "square.stack.3d.up", page: .vaults, listed: false),
        .init(key: "settings", title: "Settings", icon: "slider.horizontal.3", page: .settings, listed: false),
    ]

    /// Whether this is the layout, other than the journal's, that `vault` opens in.
    func isOpeningLayout(of vault: Vault) -> Bool {
        switch (self, Self.forSpace(vault, locked: false)) {
        case (.calendar, .calendar), (.timeline, .timeline), (.map, .map), (.photos, .photos), (.links, .links), (.files, .files): spaceVaultId == vault.id
        default: false
        }
    }

    /// The page to open when picking a space: its configured `defaultLayout` when unlocked, else its List journal.
    /// Dedicated Feed Spaces default to top-to-bottom newest-first ordering.
    static func forSpace(_ vault: Vault, locked: Bool) -> Page {
        if locked { return .journal(StreamFilter(vaultId: vault.id)) }
        if vault.isFeedSpace { return .journal(StreamFilter(sort: .newest, vaultId: vault.id)) }
        switch vault.chat?.defaultLayout {
        case "board": return .journal(StreamFilter(vaultId: vault.id, board: Board.state))
        case "calendar": return .calendar(StreamFilter(type: .todo, vaultId: vault.id, across: false))
        case "timeline": return .timeline(StreamFilter(type: .todo, vaultId: vault.id, across: false))
        case "map": return .map(StreamFilter(vaultId: vault.id, across: false))
        case "photos": return .photos(StreamFilter(vaultId: vault.id, across: false))
        case "links": return .links(StreamFilter(vaultId: vault.id, across: false))
        case "files": return .files(StreamFilter(vaultId: vault.id, across: false))
        default: return .journal(StreamFilter(vaultId: vault.id))
        }
    }

    static func destination(_ key: String) -> Destination { destinations.first { $0.key == key }! }
}

extension AppModel {
    // MARK: Photo places

    private func loadPhotoPlacesCache() async {
        let cached = (try? await repo.meta("photoPlaces", as: [PhotoPlaceRow].self)) ?? []
        rawPhotoPlaces = cached
        decodePhotoPlaces()
    }

    func decodePhotoPlaces() {
        let locked = lockedVaults
        var out: [String: KnownPhotoPlace] = [:]
        var patches: [String: PlacePatch] = [:]
        var records: [String: (data: String, record: PlaceRecord)] = [:]
        for row in rawPhotoPlaces {
            if locked.contains(row.vault_id) { continue }
            if vault(row.vault_id)?.isWithheld == true { continue }
            let record: PlaceRecord
            if let known = placeRecords[row.photo_id], known.data == row.data {
                record = known.record
            } else {
                let text: String?
                if VaultCrypto.isEncrypted(row.data) {
                    guard let key = repo.keyring.key(row.vault_id) else { continue }
                    text = VaultCrypto.decryptPayload(key, row.data, cardId: row.photo_id, vaultId: row.vault_id)
                } else {
                    text = row.data
                }
                guard let read = text.flatMap(PlaceRecord.parse) else { continue }
                record = read
            }
            records[row.photo_id] = (row.data, record)
            if let place = record.place { out[row.photo_id] = KnownPhotoPlace(vaultId: row.vault_id, mine: row.mine, place: place) }
            if row.mine { patches.merge(record.patches) { _, b in b } }
        }
        placeRecords = records
        if out != photoPlaces { photoPlaces = out }
        if patches != placePatches { placePatches = patches }
    }

    func syncPhotoPlaces() async {
        guard account != nil else { return }
        let apiClient = api
        let repoRef = repo
        var pending = (try? await repoRef.meta("photoPlacesPending", as: [PendingPhotoPlace].self)) ?? []
        if !pending.isEmpty {
            var remaining: [PendingPhotoPlace] = []
            for item in pending {
                do {
                    if item.deleted {
                        try await apiClient.removePhotoPlace(item.photoId)
                    } else if let data = item.data {
                        try await apiClient.putPhotoPlace(item.photoId, vaultId: item.vaultId, data: data)
                    }
                } catch {
                    remaining.append(item)
                }
            }
            pending = remaining
            try? await repoRef.setMeta("photoPlacesPending", remaining)
        }
        let known = try? await repoRef.meta("photoPlacesVersion", as: String.self)
        if let got = try? await apiClient.listPhotoPlaces(version: known), let rows = got.places, repo === repoRef {
            var merged = Dictionary(rows.map { ($0.photo_id, $0) }, uniquingKeysWith: { _, b in b })
            for item in pending {
                if item.deleted {
                    merged.removeValue(forKey: item.photoId)
                } else if let data = item.data {
                    merged[item.photoId] = PhotoPlaceRow(photo_id: item.photoId, vault_id: item.vaultId, data: data, mine: true)
                }
            }
            let list = Array(merged.values)
            rawPhotoPlaces = list
            decodePhotoPlaces()
            // The rows first: a version kept without them would never ask for them.
            guard (try? await repoRef.setMeta("photoPlaces", list)) != nil else { return }
            try? await repoRef.setMeta("photoPlacesVersion", got.version ?? "")
        }
    }

    /// Keeps where a photo added here was taken, with what was taken out of its files. Sealed in an encrypted space, or
    /// as `seal` says while its encryption goes on or off.
    func putPhotoPlace(photoId: String, vaultId: String, place: PhotoPlace?, patches: [String: PlacePatch] = [:], seal: Bool? = nil) {
        let record = PlaceRecord(place: place, patches: patches)
        guard !record.isEmpty else { return }
        let encrypted = seal ?? (vault(vaultId)?.isEncrypted == true)
        let encoded: String
        if encrypted {
            guard let key = repo.keyring.key(vaultId),
                  let sealed = try? VaultCrypto.encryptPayload(key, record.jsonString, cardId: photoId, vaultId: vaultId)
            else { return }
            encoded = sealed
        } else {
            encoded = record.jsonString
        }
        let row = PhotoPlaceRow(photo_id: photoId, vault_id: vaultId, data: encoded, mine: true)
        rawPhotoPlaces.removeAll { $0.photo_id == photoId }
        rawPhotoPlaces.append(row)
        if let place { photoPlaces[photoId] = KnownPhotoPlace(vaultId: vaultId, mine: true, place: place) }
        placePatches.merge(record.patches) { _, b in b }
        let repoRef = repo
        let apiClient = api
        let rawCopy = rawPhotoPlaces
        Task {
            try? await repoRef.setMeta("photoPlaces", rawCopy)
            do {
                try await apiClient.putPhotoPlace(photoId, vaultId: vaultId, data: encoded)
            } catch {
                var pending = (try? await repoRef.meta("photoPlacesPending", as: [PendingPhotoPlace].self)) ?? []
                pending.removeAll { $0.photoId == photoId }
                pending.append(PendingPhotoPlace(photoId: photoId, vaultId: vaultId, data: encoded, deleted: false))
                try? await repoRef.setMeta("photoPlacesPending", pending)
            }
        }
    }

    /// Moves this account's place for a photo or video to its copy under another ID (`reseal`), sealed or not as the copy
    /// is, with `patches` for what was taken out of the copy's files now.
    func movePhotoPlace(_ id: String, to by: String, vaultId: String, patches: [String: PlacePatch], seal: Bool) {
        guard rawPhotoPlaces.contains(where: { $0.photo_id == id && $0.mine }) else { return }
        var moved: [String: PlacePatch] = [:]
        for (old, new) in [(id, by), (Doc.originalId(id), Doc.originalId(by)), (Doc.motionId(id), Doc.motionId(by))] {
            moved[new] = patches[new] ?? placePatches[old]
        }
        putPhotoPlace(photoId: by, vaultId: vaultId, place: photoPlaces[id]?.place, patches: moved, seal: seal)
        removePhotoPlace(photoId: id, quiet: true)
    }

    func removePhotoPlace(photoId: String, quiet: Bool = false) {
        let existing = photoPlaces[photoId]
        for id in [photoId, Doc.originalId(photoId), Doc.motionId(photoId)] { placePatches.removeValue(forKey: id) }
        rawPhotoPlaces.removeAll { $0.photo_id == photoId }
        photoPlaces.removeValue(forKey: photoId)
        let repoRef = repo
        let apiClient = api
        let rawCopy = rawPhotoPlaces
        let vaultId = existing?.vaultId ?? ""
        Task {
            try? await repoRef.setMeta("photoPlaces", rawCopy)
            do {
                try await apiClient.removePhotoPlace(photoId)
            } catch {
                var pending = (try? await repoRef.meta("photoPlacesPending", as: [PendingPhotoPlace].self)) ?? []
                pending.removeAll { $0.photoId == photoId }
                pending.append(PendingPhotoPlace(photoId: photoId, vaultId: vaultId, data: nil, deleted: true))
                try? await repoRef.setMeta("photoPlacesPending", pending)
            }
        }
        if !quiet { say("Location removed") }
    }

    // MARK: Photo vision

    /// Shows `rows` of spaces that allow photo OCR, each embedding decoded once, off the main actor. The rows kept.
    @discardableResult
    private func applyPhotoVision(_ rows: [PhotoVisionRow]) async -> [PhotoVisionRow] {
        let from = repo
        let hidden = Set(vaults.filter { !$0.allowsPhotoOcr }.map(\.id))
        let (had, vectors) = (photoVision, photoVisionVectors)
        let (next, vecs) = await Task.detached {
            var next: [String: PhotoVisionRow] = [:]
            var vecs: [String: [Int8]] = [:]
            for r in rows where !hidden.contains(r.vault_id) {
                next[r.photo_id] = r
                let known = had[r.photo_id]?.updated_at == r.updated_at ? vectors[r.photo_id] : nil
                if let v = known ?? PhotoVision.decodeEmbedding(r.embedding) { vecs[r.photo_id] = v }
            }
            return (next, vecs)
        }.value
        // Another account was opened meanwhile.
        guard repo === from, account != nil else { return [] }
        if next != photoVision { photoVision = next }
        photoVisionVectors = vecs
        return Array(next.values)
    }

    private func loadPhotoVisionCache() async {
        let cached = (try? await repo.meta("photoVision", as: [PhotoVisionRow].self)) ?? []
        await applyPhotoVision(cached)
    }

    /// Asks only for what changed, and for everything when that doesn't add up to what the server has: one deleted, or a
    /// space joined or left.
    func syncPhotoVision() async {
        // A scan's are kept as it goes, and fetched with the rest once it's done.
        guard account != nil, !visionProgress.running else { return }
        let (apiClient, repoRef) = (api, repo)
        let known = try? await repoRef.meta("photoVisionVersion", as: String.self)
        let since = photoVision.values.map(\.updated_at).max() ?? 0
        guard var got = try? await apiClient.listPhotoVision(since: since, version: known), let items = got.items, repo === repoRef else { return }
        var merged = since > 0 ? photoVision : [:]
        for r in items { merged[r.photo_id] = r }
        if since > 0, merged.count != got.count {
            guard let all = try? await apiClient.listPhotoVision(), let items = all.items, repo === repoRef else { return }
            got = all
            merged = Dictionary(items.map { ($0.photo_id, $0) }, uniquingKeysWith: { _, b in b })
        }
        let rows = await applyPhotoVision(Array(merged.values))
        guard repo === repoRef, account != nil, (try? await repoRef.setMeta("photoVision", rows)) != nil else { return }
        try? await repoRef.setMeta("photoVisionVersion", got.version ?? "")
    }

    /// What was read in photos since it was last shown to search and kept: while many are scanned, every few seconds, as
    /// each time costs the whole index.
    private func takeVision(_ rows: inout [PhotoVisionRow], to: Repository) async {
        // Another account was opened meanwhile: these aren't its.
        guard !rows.isEmpty, repo === to, account != nil else { return }
        photoVision.merge(rows.map { ($0.photo_id, $0) }) { _, b in b }
        for row in rows { if let v = PhotoVision.decodeEmbedding(row.embedding) { photoVisionVectors[row.photo_id] = v } }
        rows = []
        try? await to.setMeta("photoVision", Array(photoVision.values))
    }

    /// Scans one non-encrypted photo (or video still) via Workers AI, caching the result offline. Returns an error message on failure.
    @discardableResult
    func scanPhotoVision(photoId: String, vaultId: String, data: Data, force: Bool = false) async -> String? {
        guard let v = vault(vaultId) else { return "Space not found." }
        guard v.allowsPhotoOcr else {
            return v.isEncrypted ? "Photos in encrypted spaces aren't scanned." : "Photo search & OCR is turned off for this space."
        }
        if !force, photoVision[photoId] != nil { return nil }
        let from = repo
        let prepared = await Task.detached(operation: { Attachments.prepareVision(data) }).value ?? data
        let res = await api.analyzePhotoVision(photoId, vaultId: vaultId, data: prepared, mime: "image/jpeg", force: force)
        switch res {
        case .ok(let row):
            var rows = [row]
            await takeVision(&rows, to: from)
            return nil
        case .limited(let msg), .unavailable(let msg), .encrypted(let msg), .error(let msg):
            return msg
        }
    }

    /// Automatically scans a freshly uploaded photo in the background when Search inside photos is on and the space allows OCR.
    func enqueuePhotoVision(photoId: String, vaultId: String, data: Data) {
        guard DisplayPrefs.shared.photoSearch, let v = vault(vaultId), v.allowsPhotoOcr, photoVision[photoId] == nil else { return }
        Task { _ = await self.scanPhotoVision(photoId: photoId, vaultId: vaultId, data: data, force: false) }
    }

    /// All writable photos and video stills eligible for vision indexing.
    func eligibleVisionMedia() -> [(id: String, displayId: String, vaultId: String)] {
        let allowed = Set(vaults.filter { $0.allowsPhotoOcr && $0.withheld != true && $0.canPost }.map(\.id))
        var seen: Set<String> = []
        var out: [(id: String, displayId: String, vaultId: String)] = []
        for card in index.live where card.type != .tag && allowed.contains(card.vaultId) {
            for page in [card.content] + card.morePages {
                for m in Doc.media(page) {
                    guard seen.insert(m.id).inserted else { continue }
                    let displayId: String
                    switch m {
                    case .photo(let pid):
                        let facts = Doc.mediaFacts(in: card, id: pid)
                        guard facts?.look != .sticker else { continue }
                        displayId = Doc.displayPhotoId(pid, facts: facts)
                    case .video(let f):
                        guard f.look != .sticker else { continue }
                        displayId = f.poster ?? ""
                    }
                    guard !displayId.isEmpty else { continue }
                    out.append((m.id, displayId, card.vaultId))
                }
            }
        }
        return out
    }

    func stopVisionScan() {
        visionStopRequested = true
    }

    /// Scans all unindexed non-encrypted photos in sequence, reporting progress to Settings.
    func backfillPhotoVision() {
        guard !visionProgress.running else { return }
        let missing = eligibleVisionMedia().filter { photoVision[$0.id] == nil }
        guard !missing.isEmpty else { return }
        visionStopRequested = false
        visionProgress = VisionScanProgress(running: true, done: 0, total: missing.count, limited: false, unavailable: false)
        Task {
            var done = 0
            var read: [PhotoVisionRow] = []
            var shown = ContinuousClock.now
            let from = repo
            for item in missing {
                if repo !== from { return }
                if visionStopRequested || account == nil { break }
                if photoVision[item.id] != nil {
                    done += 1
                    visionProgress.done = done
                    continue
                }
                if let raw = await Attachments.shared.data(item.displayId, model: self) {
                    let prepared = await Task.detached(operation: { Attachments.prepareVision(raw) }).value ?? raw
                    let res = await api.analyzePhotoVision(item.id, vaultId: item.vaultId, data: prepared, mime: "image/jpeg", force: false)
                    switch res {
                    case .ok(let row):
                        read.append(row)
                        if shown.duration(to: .now) > .seconds(5) {
                            await takeVision(&read, to: from)
                            shown = .now
                        }
                    case .limited:
                        await takeVision(&read, to: from)
                        visionProgress = VisionScanProgress(running: false, done: done, total: missing.count, limited: true, unavailable: false)
                        return
                    case .unavailable:
                        await takeVision(&read, to: from)
                        visionProgress = VisionScanProgress(running: false, done: done, total: missing.count, limited: false, unavailable: true)
                        return
                    case .encrypted, .error:
                        break
                    }
                }
                done += 1
                visionProgress.done = done
            }
            await takeVision(&read, to: from)
            visionProgress.running = false
        }
    }

    /// Embeds a query on the server (cached in memory) and returns matching photo IDs by Int8 cosine similarity. Only with
    /// Search inside photos on, and never while a space that doesn't allow photo OCR is open among those searched (`vaultId`, or all).
    func searchSemanticPhotos(_ query: String, vaultId: String? = nil) async -> Set<String> {
        let among = vaults.contains { (vaultId == nil || $0.id == vaultId) && !$0.allowsPhotoOcr && !lockedVaults.contains($0.id) }
        guard DisplayPrefs.shared.photoSearch, !among else { return [] }
        let clean = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard clean.count >= 2, !photoVisionVectors.isEmpty else { return [] }
        let qVec: [Int8]?
        if let cached = visionQueryCache[clean] {
            qVec = cached
        } else {
            let b64 = await api.embedPhotoQuery(clean)
            let decoded = PhotoVision.decodeEmbedding(b64)
            if visionQueryCache.count >= 80, let firstKey = visionQueryCache.keys.first {
                visionQueryCache.removeValue(forKey: firstKey)
            }
            visionQueryCache[clean] = decoded
            qVec = decoded
        }
        guard let qVec else { return [] }
        return Set(PhotoVision.semanticMatches(query: qVec, vectors: photoVisionVectors).keys)
    }

    /// Periodic fallback sync while the app is active (live SSE handles real-time updates).
    func syncPeriodically() async {
        while !Task.isCancelled {
            if liveActive, account != nil {
                // Not waited for: a long upload doesn't hold up syncing.
                Task { await Attachments.shared.upload(model: self) }
                await Drafts.shared.sync()
                await syncFeedReads()
                await AttachmentKeeper.shared.sweep(model: self)
                await syncPhotoPlaces()
                await syncPhotoVision()
                await Translations.shared.syncFromServer(model: self)
                Translations.shared.upgradeDeviceFallbacksIfNeeded(model: self)
            }
            try? await Task.sleep(for: .seconds(300))
            if liveActive, account != nil {
                await sync?.sync()
                autoArchiveIfDue()
                pruneExpiredDisappearingIfDue()
                if index.live.contains(where: { $0.viewOnce }) {
                    await ViewOnceStore.shared.refresh(api: api)
                }
            }
        }
    }
}
