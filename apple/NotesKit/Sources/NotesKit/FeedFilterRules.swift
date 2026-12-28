import Foundation

/// One of the Source or Platform chip's choices. `count` is nil for platforms.
public struct FeedSourceChoice: Identifiable, Sendable, Equatable {
    public let key: String
    public let label: String
    public let count: Int?

    public var id: String { key }

    public init(key: String, label: String, count: Int? = nil) {
        self.key = key
        self.label = label
        self.count = count
    }
}

/// A category picked on a post. It belongs to its own board: Stock's 新聞 isn't Gossiping's.
public struct FeedCategoryPick: Hashable, Sendable {
    public let category: String
    public let sourceKey: String?

    public init(category: String, sourceKey: String? = nil) {
        self.category = category
        self.sourceKey = sourceKey
    }
}

public enum FeedGenderFilter: String, CaseIterable, Sendable {
    case all = ""
    case male = "M"
    case female = "F"
    case other = "other"

    public var menuLabel: String {
        switch self {
        case .all: "All genders"
        case .male: "Male (藍頭)"
        case .female: "Female (粉頭)"
        case .other: "Other / Unspecified"
        }
    }
}

/// The feed list's filter chips, as the web's `feedFilters.ts`.
public enum FeedFilterRules {
    private static let platforms = [
        "instagram", "threads", "x", "facebook", "ptt", "dcard", "youtube", "reddit", "bluesky", "mastodon", "rss", "web",
    ]
    private static let beforeTag = Set("([「『（【,，、。!！?？:：;；")
    private static let afterTag = Set(")]」』）】#＃,，、。!！?？:：;；")

    /// The boards that have posts in one space: up to 50, the most first.
    public static func sources(_ feeds: some Sequence<CardFeedSource?>, spaceName: String?, settings: Vault.FeedSettings?) -> [FeedSourceChoice] {
        var counts: [String: Int] = [:]
        for feed in feeds {
            let key = FeedDigest.feedSourceKey(feed)
            if !key.isEmpty { counts[key, default: 0] += 1 }
        }
        let space = cleaned(spaceName)
        return counts
            .sorted { $0.value != $1.value ? $0.value > $1.value : $0.key < $1.key }
            .prefix(50)
            .map { key, count in
                let label = withoutSpacePlatform(sourceLabel(key), space: space)
                let sensitive = FeedDigest.isFeedSourceKeySensitive(key, settings: settings)
                return FeedSourceChoice(key: key, label: sensitive ? "\(label) · Sensitive" : label, count: count)
            }
    }

    /// The sites that have posts over all feeds, always in the same order.
    public static func platforms(present: Set<String>) -> [FeedSourceChoice] {
        platforms.filter(present.contains).map { FeedSourceChoice(key: $0, label: PttFeeds.platformLabel($0), count: nil) }
    }

    public static func platform(of feed: CardFeedSource?) -> String? {
        guard let feed else { return nil }
        let platform = cleaned(feed.platform)
        return platforms.contains(platform) ? platform : "web"
    }

    public static func sourceLabel(_ key: String) -> String {
        let label = FeedDigest.formatSourceKeyLabel(key)
        return label.isEmpty ? key : label
    }

    /// "Stock › 新聞", or only the category in a space that is that board.
    public static func label(of pick: FeedCategoryPick, spaceName: String?) -> String {
        guard let key = pick.sourceKey, !key.isEmpty else { return pick.category }
        let board = sourceLabel(key)
        let space = cleaned(spaceName)
        let low = board.lowercased()
        if !space.isEmpty, space == low || ["ptt ", "dcard "].contains(where: { low.hasPrefix($0) && low.dropFirst($0.count) == space }) {
            return pick.category
        }
        return "\(withoutSpacePlatform(board, space: space)) › \(pick.category)"
    }

    public static func matches(_ pick: FeedCategoryPick?, category: String?, sourceKey: String?) -> Bool {
        guard let pick else { return true }
        guard let category, !category.isEmpty, category == pick.category else { return false }
        guard let board = pick.sourceKey, !board.isEmpty else { return true }
        return sourceKey == board
    }

    /// Whether a post has the #tag picked: among its own, or written in it. `words` is only asked for when it's needed.
    public static func matchesTag(_ tag: String?, feed: CardFeedSource?, words: () -> String) -> Bool {
        let low = cleaned(String((tag ?? "").drop { $0 == "#" || $0 == "＃" }))
        guard !low.isEmpty else { return true }
        if feed?.dcardTopics.contains(where: { cleaned($0) == low }) == true { return true }
        return hasTag(words().lowercased(), low)
    }

    public static func matchesGender(_ filter: FeedGenderFilter, feed: CardFeedSource?) -> Bool {
        guard filter != .all else { return true }
        guard platform(of: feed) == "dcard" else { return false }
        let gender = feed?.dcardAuthorGender
        return switch filter {
        case .all: true
        case .male: gender == .M
        case .female: gender == .F
        case .other: gender != .M && gender != .F
        }
    }

    /// `tag` after a #, standing on its own: neither in an address nor the start of a longer one.
    private static func hasTag(_ text: String, _ tag: String) -> Bool {
        text.ranges(of: tag).contains { found in
            guard found.lowerBound > text.startIndex else { return false }
            let hash = text.index(before: found.lowerBound)
            guard text[hash] == "#" || text[hash] == "＃" else { return false }
            if hash > text.startIndex {
                let before = text[text.index(before: hash)]
                guard before.isWhitespace || beforeTag.contains(before) else { return false }
            }
            guard found.upperBound < text.endIndex else { return true }
            let after = text[found.upperBound]
            return after.isWhitespace || afterTag.contains(after)
        }
    }

    private static func cleaned(_ text: String?) -> String {
        (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// Leaves "PTT " or "Dcard " out of a board's name in a space already named after that site.
    private static func withoutSpacePlatform(_ label: String, space: String) -> String {
        for site in ["ptt", "dcard"] where space.hasPrefix(site) && label.lowercased().hasPrefix("\(site) ") {
            return String(label.dropFirst(site.count + 1))
        }
        return label
    }
}

/// A topic of the posts' summaries, and how it does against the time before.
public struct FeedLabelTrend: Identifiable, Sendable, Equatable {
    public let key: String
    public let label: String
    public let recentCount: Int
    public let totalCount: Int
    /// Nil with none of it before.
    public let deltaPct: Int?

    public var id: String { key }

    /// Beside its name: new, up, down, or how many posts have it.
    public var badge: String {
        guard let deltaPct else { return recentCount >= 2 ? "NEW" : "\(recentCount)" }
        if deltaPct >= 60, recentCount >= 2 { return "↑ +\(deltaPct)%" }
        if deltaPct >= 20 { return "↗ +\(deltaPct)%" }
        return deltaPct <= -25 ? "↘ \(deltaPct)%" : "\(recentCount)"
    }

    /// The topics of the posts from the last `windowMs` and the same time before it, the most recent posts first.
    public static func of(_ posts: some Sequence<(createdAt: Int64, labels: [String])>, nowMs: Int64, windowMs: Int64) -> [FeedLabelTrend] {
        var found: [String: (label: String, recent: Int, prior: Int, total: Int)] = [:]
        for post in posts where post.createdAt <= nowMs + 5 * 60_000 {
            var seen: Set<String> = []
            for label in post.labels {
                let key = FeedDigest.feedLabelKey(label)
                guard !key.isEmpty, seen.insert(key).inserted else { continue }
                var topic = found[key] ?? (label, 0, 0, 0)
                topic.total += 1
                if post.createdAt >= nowMs - windowMs { topic.recent += 1 } else if post.createdAt >= nowMs - 2 * windowMs { topic.prior += 1 }
                found[key] = topic
            }
        }
        return found
            .filter { $0.value.recent + $0.value.prior > 0 }
            .map { key, topic in
                let change = Double(topic.recent - topic.prior) / Double(topic.prior) * 100
                return FeedLabelTrend(
                    key: key, label: topic.label, recentCount: topic.recent, totalCount: topic.total,
                    deltaPct: topic.prior == 0 ? nil : Int((change + 0.5).rounded(.down))
                )
            }
            .sorted {
                if $0.recentCount != $1.recentCount { return $0.recentCount > $1.recentCount }
                if $0.totalCount != $1.totalCount { return $0.totalCount > $1.totalCount }
                return $0.label.localizedCompare($1.label) == .orderedAscending
            }
    }
}
