import Foundation

/// Per-space read state (`at` timestamp + optional manual `unread` flag), synced privately across the user's own
/// devices via `Drafts` (`kind: "seen"`, never exposed to other members). Mirrors the web app's `vaultSeen.ts`.
public struct SeenEntry: Codable, Sendable, Equatable {
    /// When the newest entry seen was written.
    public var at: Int64
    /// When the newest feed post seen reached the space (`importedAt`). Apart from `at`, as posts don't arrive in the
    /// order they were published: one from this morning fetched after a visit at noon is new, though older than what was
    /// seen then.
    public var feedAt: Int64?
    /// Present and `true` only when the space was explicitly marked as unread.
    public var unread: Bool?

    public init(at: Int64, feedAt: Int64? = nil, unread: Bool? = nil) {
        self.at = max(0, at)
        self.feedAt = feedAt.flatMap { $0 > 0 ? $0 : nil }
        self.unread = unread == true ? true : nil
    }

    public var isUnread: Bool { unread == true }

    public var json: JSONValue {
        var obj: [String: JSONValue] = ["at": .int(at)]
        if let feedAt { obj["feedAt"] = .int(feedAt) }
        if isUnread { obj["unread"] = .bool(true) }
        return .object(obj)
    }

    /// Parses either `{ at, feedAt?, unread? }` or a legacy plain timestamp number.
    public init?(_ json: JSONValue?) {
        guard let json else { return nil }
        if let n = Self.nonNegativeInt64(json) {
            self.init(at: n)
            return
        }
        guard let obj = json.objectValue else { return nil }
        let at = obj["at"].flatMap(Self.nonNegativeInt64) ?? 0
        let unread = obj["unread"]?.boolValue == true
        self.init(at: at, feedAt: obj["feedAt"].flatMap(Self.nonNegativeInt64), unread: unread ? true : nil)
    }

    private static func nonNegativeInt64(_ v: JSONValue) -> Int64? {
        switch v {
        case .int(let i) where i >= 0: return i
        case .double(let d) where d.isFinite && d >= 0 && d < Double(Int64.max): return Int64(d)
        default: return nil
        }
    }
}

/// The newest a space holds.
public struct Newest: Sendable, Equatable {
    /// When its newest entry was written or, a feed post, published.
    public var at: Int64 = 0
    /// When its newest feed post reached the space.
    public var feedAt: Int64 = 0
    /// When its newest entry that isn't a feed post was written.
    public var writtenAt: Int64 = 0

    public init(at: Int64 = 0, feedAt: Int64 = 0, writtenAt: Int64 = 0) {
        self.at = at
        self.feedAt = feedAt
        self.writtenAt = writtenAt
    }
}

/// Works out what the open space marks as seen. Messages are read as they come in while it's open, as in a chat. Feed
/// posts aren't: a feed left open on one screen would keep marking hundreds as seen on every device. They count from the
/// last visit, which is opening the space, clicking it again or refreshing it, and what the sync that comes with it
/// brings in. Mirrors the web's journal.
public struct SpaceVisit: Sendable, Equatable {
    /// How long after a visit what arrives still belongs to it: opening the app shows this device's copy first, and the
    /// sync brings the rest a moment later.
    public static let settlesMs: Int64 = 15_000
    private var vaultId = ""
    private var writtenAt: Int64 = 0
    private var refreshes = 0
    private var visitedAt: Int64 = 0

    public init() {}

    /// What to mark as seen, or nil for nothing. `counts` is whether the space has an unread badge at all.
    public mutating func update(
        vaultId: String, newest: Newest, counts: Bool, markedUnread: Bool, refreshes: Int, revisitedAt: Int64, now: Int64
    ) -> Newest? {
        let was = self
        let visited = was.vaultId != vaultId || was.refreshes != refreshes
        self.vaultId = vaultId
        self.writtenAt = newest.writtenAt
        self.refreshes = refreshes
        visitedAt = visited ? now : max(was.visitedAt, revisitedAt)
        if visited {
            guard (counts && newest.at > 0) || markedUnread else { return nil }
            return newest.at > 0 ? newest : Newest(at: now)
        }
        // Marked unread by hand while it's open, it stays so until it's opened again.
        guard counts, !markedUnread else { return nil }
        if now - visitedAt < Self.settlesMs { return newest }
        return newest.writtenAt > was.writtenAt ? Newest(at: newest.writtenAt) : nil
    }
}

/// Pure read-state merging, unread badge counting, and unread-divider placement.
public enum VaultSeen {
    public struct UnreadDivider: Sendable, Equatable {
        public let beforeId: String
        public let count: Int

        public init(beforeId: String, count: Int) {
            self.beforeId = beforeId
            self.count = count
        }

        public var label: String {
            count == 1 ? "1 unread message" : "\(count) unread messages"
        }
    }

    /// Advances a space's read watermarks to at least `at` and `feedAt` and clears any manual unread flag.
    /// Returns `nil` when nothing changed.
    public static func markSeen(local: SeenEntry?, at: Int64, feedAt: Int64 = 0) -> SeenEntry? {
        let next = SeenEntry(at: max(local?.at ?? 0, at), feedAt: max(local?.feedAt ?? 0, feedAt))
        return next == local ? nil : next
    }

    /// Marks a space as unread manually without losing its last-seen timestamps.
    /// Returns `nil` if already marked unread.
    public static func markUnread(local: SeenEntry?) -> SeenEntry? {
        if local?.isUnread == true { return nil }
        return SeenEntry(at: local?.at ?? 0, feedAt: local?.feedAt, unread: true)
    }

    /// Merges a remote `seen` draft from another device: never regresses the watermarks unless remote explicitly
    /// toggled manual unread. Returns `nil` when no local update is needed.
    public static func mergeRemote(local: SeenEntry?, remote: SeenEntry) -> SeenEntry? {
        let localFeedAt = local?.feedAt ?? 0
        let feedAt = max(localFeedAt, remote.feedAt ?? 0)
        if let local, remote.at < local.at, feedAt == localFeedAt, !remote.isUnread { return nil }
        let merged = SeenEntry(at: max(local?.at ?? 0, remote.at), feedAt: feedAt, unread: remote.unread)
        return merged == local ? nil : merged
    }

    /// Whether an entry came after what `seen` covers: a feed post by when it reached the space, the rest by when they
    /// were written.
    public static func isNew(_ card: Card, feed: CardFeedSource?, since seen: SeenEntry?) -> Bool {
        if let importedAt = feed?.importedAt { return importedAt > (seen?.feedAt ?? 0) }
        return card.createdAt > (seen?.at ?? 0)
    }

    /// What seeing everything a space holds now marks as seen. While locked, an encrypted space knows only when its
    /// entries changed.
    public static func newest(in vaultId: String, index: CardIndex, sharedInto: SharedInto, encrypted: Bool = false) -> Newest {
        newest(of: index.live.lazy.filter { $0.isEntry && ($0.vaultId == vaultId || sharedInto[$0.id]?.contains(vaultId) == true) }, encrypted: encrypted)
    }

    public static func newest(of cards: some Sequence<Card>, encrypted: Bool = false) -> Newest {
        var newest = Newest()
        for card in cards {
            let at = encrypted ? max(card.createdAt, card.updatedAt) : card.createdAt
            newest.at = max(newest.at, at)
            if card.payload["feed"] == nil { newest.writtenAt = max(newest.writtenAt, at) }
            newest.feedAt = max(newest.feedAt, card.feedImportedAt ?? 0)
        }
        return newest
    }

    /// Counts unread entries from other members in shared spaces, visited Telegram chats, and visited personal
    /// feed-linked spaces (unless Calm Mode is enabled; without posts already read, muted or sensitive), plus any visible
    /// (non-withheld, non-archived, non-locked-hidden) space manually marked as unread.
    public static func unreadCounts(
        index: CardIndex,
        sharedInto: SharedInto,
        vaults: [Vault],
        locked: Set<String>,
        accountId: String,
        seen: [String: SeenEntry],
        isRead: (String) -> Bool = { _ in false }
    ) -> [String: Int] {
        var sharedIds = Set<String>()
        var telegramIds = Set<String>()
        var feedEligibleIds = Set<String>()
        var readableIds = Set<String>()
        var lockedSharedIds = Set<String>()
        var ownAliasByVault: [String: String] = [:]
        var vaultFeedById: [String: Vault.FeedSettings] = [:]
        for v in vaults {
            if let fs = v.chat?.feed { vaultFeedById[v.id] = fs }
            if v.isWithheld || v.isArchived { continue }
            // Hidden spaces that are locked must never inflate unread counts or badges.
            if v.hidden && locked.contains(v.id) { continue }
            // Always keep the space eligible for explicit manual "Mark as unread", even in Calm Mode.
            readableIds.insert(v.id)
            if v.chat?.feed?.calmMode == true { continue }
            if let aliasId = v.my_alias_id, !aliasId.isEmpty { ownAliasByVault[v.id] = aliasId }
            if locked.contains(v.id) {
                if (v.members ?? 1) > 1 || (v.isChatSpace && !v.isSavedMessages && (seen[v.id]?.at ?? 0) > 0) {
                    lockedSharedIds.insert(v.id)
                }
                continue
            }
            if (v.members ?? 1) > 1 {
                sharedIds.insert(v.id)
            } else if v.isChatSpace && !v.isSavedMessages && (seen[v.id]?.at ?? 0) > 0 {
                telegramIds.insert(v.id)
            } else if (seen[v.id]?.at ?? 0) > 0 {
                feedEligibleIds.insert(v.id)
            }
        }
        var counts: [String: Int] = [:]
        if !sharedIds.isEmpty || !telegramIds.isEmpty || !feedEligibleIds.isEmpty {
            func countIfUnread(_ card: Card, authorId: String, feed: CardFeedSource?, in vaultId: String) {
                let isFeed = feed != nil
                let tracked = sharedIds.contains(vaultId) || telegramIds.contains(vaultId) || (isFeed && feedEligibleIds.contains(vaultId))
                guard tracked else { return }
                if isFeed && FeedDigest.isFeedCardSensitive(feed, settings: vaultFeedById[vaultId]) { return }
                if !isFeed, let aliasId = ownAliasByVault[vaultId], authorId == aliasId { return }
                guard isNew(card, feed: feed, since: seen[vaultId]) else { return }
                // A muted post isn't shown in the feed, so a count holding it could never be reached.
                if isFeed, let settings = vaultFeedById[vaultId],
                   settings.mutedAuthors?.isEmpty == false || settings.mutedKeywords?.isEmpty == false,
                   FeedDisplay.feedMuteReason(feed: feed, textHaystack: "\(card.title) \(Doc.plainText(card.content))", settings: settings) != nil { return }
                counts[vaultId, default: 0] += 1
            }
            for card in index.live {
                guard card.isEntry, !card.archived, !card.template else { continue }
                let feed = card.feed
                if feed != nil && (isRead(card.id) || FeedDigest.isFeedCardSensitive(feed, settings: vaultFeedById[card.vaultId])) { continue }
                if feed == nil {
                    guard let author = card.author, author.id != accountId else { continue }
                }
                let authorId = card.author?.id ?? ""
                countIfUnread(card, authorId: authorId, feed: feed, in: card.vaultId)
                if let extras = sharedInto[card.id] {
                    for vaultId in extras where vaultId != card.vaultId {
                        countIfUnread(card, authorId: authorId, feed: feed, in: vaultId)
                    }
                }
            }
        }
        for vaultId in lockedSharedIds {
            guard let items = index.lockedActivity[vaultId], !items.isEmpty else { continue }
            let lastSeen = seen[vaultId]?.at ?? 0
            let ownAlias = ownAliasByVault[vaultId]
            var n = 0
            for item in items {
                if let authorId = item.authorId {
                    if authorId == accountId || (ownAlias != nil && authorId == ownAlias) { continue }
                }
                if item.at > lastSeen { n += 1 }
            }
            if n > 0 { counts[vaultId] = n }
        }
        for vaultId in readableIds {
            if seen[vaultId]?.isUnread == true && counts[vaultId] == nil {
                counts[vaultId] = 1
            }
        }
        return counts
    }

    /// Computes the "N unread messages" divider placement on entering an unfiltered written-order chat space,
    /// before `markSeen` advances the watermark.
    public static func unreadDivider(
        items: [StreamItem],
        vault: Vault,
        prevSeen: SeenEntry?,
        accountId: String
    ) -> UnreadDivider? {
        let isShared = (vault.members ?? 1) > 1
        guard isShared || (prevSeen?.at ?? 0) > 0 else { return nil }
        var beforeId: String?
        var count = 0
        for item in items {
            let card = item.card
            if SpaceEvents.isEventLine(card.id) || card.isService { continue }
            let feed = card.feed
            if feed == nil {
                guard let author = card.author, !Presence.isOwnAuthor(author.id, accountId: accountId, vault: vault) else { continue }
            }
            if isNew(card, feed: feed, since: prevSeen) {
                if beforeId == nil { beforeId = card.id }
                count += 1
            }
        }
        guard let beforeId, count > 0 else { return nil }
        return UnreadDivider(beforeId: beforeId, count: count)
    }
}
