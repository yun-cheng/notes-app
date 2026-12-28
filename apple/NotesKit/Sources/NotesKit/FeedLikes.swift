import Foundation

/// Like and Less like this on a feed post: 1, -1, or 0 for neither. Mirrors the web's `useFeedVote.ts`.
public enum FeedVote {
    /// The vote after picking More like this (1) or Less like this (-1): the one that's on is taken back.
    public static func after(_ current: Int, picking: Int) -> Int {
        current == picking ? 0 : picking
    }

    /// What a vote says once it's saved. For You says nothing of one taken back.
    public static func toast(from previous: Int, to next: Int, saysTakenBack: Bool) -> String? {
        if next > 0 { return "Liked · boosts similar topics & author" }
        if next < 0 { return "Dialed down similar topics & author" }
        guard saysTakenBack else { return nil }
        return previous < 0 ? "No longer shown less" : "Removed like"
    }
}

/// How posts already read, or saved, are sorted: by when they were, or as For You and Hot rank them.
public enum FeedReadSort: Sendable, CaseIterable {
    case time, rank

    public func label(saved: Bool) -> String {
        switch self {
        case .time: saved ? "Saved time" : "Read time"
        case .rank: "Rank"
        }
    }
}

public enum FeedOrder {
    /// Latest first by when each was read or saved; at the same time, the better ranked, then the newer.
    public static func byTime(_ items: [StreamItem], times: [String: Int64], scores: [String: Double] = [:]) -> [StreamItem] {
        items.sorted { a, b in
            let ta = times[a.card.id] ?? 0, tb = times[b.card.id] ?? 0
            if ta != tb { return ta > tb }
            let sa = scores[a.card.id] ?? 0, sb = scores[b.card.id] ?? 0
            if sa != sb { return sa > sb }
            return newer(a.card, b.card)
        }
    }

    /// Hot: the most likes and comments for its age, then the most pushes or likes, then the newer.
    public static func byHeat(_ items: [StreamItem], nowMs: Int64) -> [StreamItem] {
        let ranked = items.map { item -> (item: StreamItem, velocity: Double, likes: Int) in
            let feed = item.card.feed
            let velocity = FeedDigest.computeRawEngagement(feed).map {
                FeedDigest.computePostVelocity(engagement: $0, ageMs: Double(max(0, nowMs - item.card.createdAt)))
            }
            return (item, velocity ?? 0, feed?.pttPushScore ?? feed?.dcardLikeCount ?? 0)
        }
        return ranked.sorted { a, b in
            if a.velocity != b.velocity { return a.velocity > b.velocity }
            if a.likes != b.likes { return a.likes > b.likes }
            return newer(a.item.card, b.item.card)
        }.map(\.item)
    }

    private static func newer(_ a: Card, _ b: Card) -> Bool {
        a.createdAt != b.createdAt ? a.createdAt > b.createdAt : a.id > b.id
    }
}
