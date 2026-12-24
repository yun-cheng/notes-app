import Foundation

/// Per-space read state (`at` timestamp + optional manual `unread` flag), synced privately across the user's own
/// devices via `Drafts` (`kind: "seen"`, never exposed to other members). Mirrors the web app's `vaultSeen.ts`.
public struct SeenEntry: Codable, Sendable, Equatable {
    public var at: Int64
    /// Present and `true` only when the space was explicitly marked as unread.
    public var unread: Bool?

    public init(at: Int64, unread: Bool? = nil) {
        self.at = max(0, at)
        self.unread = unread == true ? true : nil
    }

    public var isUnread: Bool { unread == true }

    public var json: JSONValue {
        if isUnread {
            return .object(["at": .int(at), "unread": .bool(true)])
        }
        return .object(["at": .int(at)])
    }

    /// Parses either `{ at, unread? }` or a legacy plain timestamp number.
    public init?(_ json: JSONValue?) {
        guard let json else { return nil }
        if let n = Self.nonNegativeInt64(json) {
            self.init(at: n)
            return
        }
        guard let obj = json.objectValue else { return nil }
        let at = obj["at"].flatMap(Self.nonNegativeInt64) ?? 0
        let unread = obj["unread"]?.boolValue == true
        self.init(at: at, unread: unread ? true : nil)
    }

    private static func nonNegativeInt64(_ v: JSONValue) -> Int64? {
        switch v {
        case .int(let i) where i >= 0: return i
        case .double(let d) where d.isFinite && d >= 0 && d < Double(Int64.max): return Int64(d)
        default: return nil
        }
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

    /// Advances a space's read watermark to at least `at` and clears any manual unread flag.
    /// Returns `nil` when nothing changed.
    public static func markSeen(local: SeenEntry?, at: Int64) -> SeenEntry? {
        let nextAt = max(local?.at ?? 0, max(0, at))
        if let local, local.at == nextAt, !local.isUnread { return nil }
        return SeenEntry(at: nextAt)
    }

    /// Marks a space as unread manually without losing its last-seen timestamp.
    /// Returns `nil` if already marked unread.
    public static func markUnread(local: SeenEntry?) -> SeenEntry? {
        if local?.isUnread == true { return nil }
        return SeenEntry(at: local?.at ?? 0, unread: true)
    }

    /// Merges a remote `seen` draft from another device: never regresses the watermark unless remote explicitly
    /// toggled manual unread. Returns `nil` when no local update is needed.
    public static func mergeRemote(local: SeenEntry?, remote: SeenEntry) -> SeenEntry? {
        if let local, local.at == remote.at, local.isUnread == remote.isUnread { return nil }
        if let local, remote.at < local.at, !remote.isUnread { return nil }
        let nextAt = max(local?.at ?? 0, remote.at)
        let merged = SeenEntry(at: nextAt, unread: remote.isUnread ? true : nil)
        return merged == local ? nil : merged
    }

    /// Counts unread entries from other members in shared spaces, visited Telegram chats, and visited personal
    /// feed-linked spaces (unless Calm Mode is enabled), plus any visible (non-withheld, non-archived,
    /// non-locked-hidden) space manually marked as unread.
    public static func unreadCounts(
        index: CardIndex,
        sharedInto: SharedInto,
        vaults: [Vault],
        locked: Set<String>,
        accountId: String,
        seen: [String: SeenEntry]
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
            func countIfUnread(_ card: Card, authorId: String, isFeed: Bool, in vaultId: String) {
                let tracked = sharedIds.contains(vaultId) || telegramIds.contains(vaultId) || (isFeed && feedEligibleIds.contains(vaultId))
                guard tracked else { return }
                if isFeed && FeedDigest.isFeedCardSensitive(card.feed, settings: vaultFeedById[vaultId]) { return }
                if !isFeed, let aliasId = ownAliasByVault[vaultId], authorId == aliasId { return }
                if card.createdAt > (seen[vaultId]?.at ?? 0) {
                    counts[vaultId, default: 0] += 1
                }
            }
            for card in index.live {
                guard card.isEntry, !card.archived, !card.template else { continue }
                let isFeed = card.feed != nil
                if isFeed && FeedDigest.isFeedCardSensitive(card.feed, settings: vaultFeedById[card.vaultId]) { continue }
                if !isFeed {
                    guard let author = card.author, author.id != accountId else { continue }
                }
                let authorId = card.author?.id ?? ""
                countIfUnread(card, authorId: authorId, isFeed: isFeed, in: card.vaultId)
                if let extras = sharedInto[card.id] {
                    for vaultId in extras where vaultId != card.vaultId {
                        countIfUnread(card, authorId: authorId, isFeed: isFeed, in: vaultId)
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
        prevSeen: Int64,
        accountId: String
    ) -> UnreadDivider? {
        let isShared = (vault.members ?? 1) > 1
        guard isShared || prevSeen > 0 else { return nil }
        var beforeId: String?
        var count = 0
        for item in items {
            let card = item.card
            if SpaceEvents.isEventLine(card.id) || card.isService { continue }
            guard let author = card.author, !Presence.isOwnAuthor(author.id, accountId: accountId, vault: vault) else { continue }
            if card.createdAt > prevSeen {
                if beforeId == nil { beforeId = card.id }
                count += 1
            }
        }
        guard let beforeId, count > 0 else { return nil }
        return UnreadDivider(beforeId: beforeId, count: count)
    }
}
