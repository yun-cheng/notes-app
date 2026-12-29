import Foundation

/// How often a feed post was scrolled past without being opened, and how many comments it had the last time.
public struct FeedPass: Codable, Sendable, Equatable {
    public let times: Int
    public let comments: Int?

    public init(times: Int, comments: Int? = nil) {
        self.times = times
        self.comments = comments
    }

    /// More than this counts no further.
    public static let maxTimes = 3
    private static let deltas = [0, -12, -35, -120]
    private static let reasons = ["", "Scrolled past once", "Scrolled past twice", "Scrolled past 3 times or more"]

    /// What it takes off the post's score in For You, as `src/domain/feedPasses.ts`; `spec/vectors/feed-passes.json` holds
    /// them to it. Many new comments since take one time off.
    public func penalty(for feed: CardFeedSource?) -> FeedRankReason? {
        let counted = min(Self.maxTimes, times) - (isRevived(now: Self.commentCount(feed)) ? 1 : 0)
        return counted > 0 ? FeedRankReason(text: Self.reasons[counted], delta: Self.deltas[counted]) : nil
    }

    private func isRevived(now: Int?) -> Bool {
        guard let comments, let now else { return false }
        return Double(now - comments) >= max(20, Double(comments) * 0.5)
    }

    public static func commentCount(_ feed: CardFeedSource?) -> Int? {
        (feed?.dcardCommentCount ?? feed?.pttCommentCount).flatMap { $0 >= 0 ? $0 : nil }
    }
}

/// One account's posts scrolled past, on this device or, as the server last said, on any other. Kept here too, for a feed
/// opened again to rank with them at once.
public struct FeedPassBook: Sendable, Equatable {
    struct Entry: Codable, Sendable, Equatable {
        var times: Int
        var comments: Int?
        /// When it was passed on this device, or 0 if only the server said so.
        var at: Int64
        var space: String
    }

    static let maxStored = 600
    /// One this new may still be on its way to the server.
    static let unsentMs: Int64 = 60_000

    private var entries: [String: Entry] = [:]
    /// The latest last.
    private var order: [String] = []

    public init() {}

    public var passes: [String: FeedPass] { entries.mapValues { FeedPass(times: $0.times, comments: $0.comments) } }

    public mutating func note(_ cardId: String, comments: Int?, space: String, nowMs: Int64) {
        put(cardId, Entry(times: min(FeedPass.maxTimes, (entries[cardId]?.times ?? 0) + 1), comments: comments, at: nowMs, space: space))
    }

    @discardableResult
    public mutating func forget(_ cardId: String) -> Bool {
        guard entries.removeValue(forKey: cardId) != nil else { return false }
        order.removeAll { $0 == cardId }
        return true
    }

    /// Takes the server's counts for the posts of `spaces`, the ones it was asked about. `spaceOf` is nil for a post that isn't
    /// on this device.
    public mutating func take(_ server: [String: FeedPass], spaces: Set<String>, nowMs: Int64, spaceOf: (String) -> String?) {
        order.removeAll { id in
            guard let entry = entries[id], spaces.contains(entry.space), nowMs - entry.at > Self.unsentMs else { return false }
            entries[id] = nil
            return true
        }
        for (id, pass) in server.sorted(by: { $0.key < $1.key }) where pass.times > 0 {
            guard let space = spaceOf(id), spaces.contains(space) else { continue }
            if let here = entries[id], here.times > pass.times { continue }
            put(id, Entry(times: pass.times, comments: pass.comments, at: entries[id]?.at ?? 0, space: space))
        }
    }

    private mutating func put(_ cardId: String, _ entry: Entry) {
        if entries.updateValue(entry, forKey: cardId) != nil { order.removeAll { $0 == cardId } }
        order.append(cardId)
    }

    // MARK: - On the device

    private struct Stored: Codable {
        let id: String, entry: Entry
    }

    public init(stored: Data) {
        for item in (try? JSONDecoder().decode([Stored].self, from: stored)) ?? [] where item.entry.times > 0 { put(item.id, item.entry) }
    }

    /// What may be written to the device, where it stays while spaces are locked: only what's from `openSpaces`, those with no
    /// PIN that aren't hidden. Nil when there's nothing.
    public func encoded(openSpaces: Set<String>) -> Data? {
        let kept = order.compactMap { id in entries[id].flatMap { openSpaces.contains($0.space) ? Stored(id: id, entry: $0) : nil } }
        return kept.isEmpty ? nil : try? JSONEncoder().encode(kept.suffix(Self.maxStored))
    }
}

/// Which posts are scrolled past: on screen long enough, then gone past the top. By where the rows are, since a list lets go
/// of a row for other reasons too.
public struct FeedPassTracker: Sendable {
    public typealias Span = ClosedRange<Double>

    static let minMs: Int64 = 1_500

    private struct Seen { var since: Int64, row: Span }
    private var seen: [String: Seen] = [:]
    private var last: (at: Int64, screen: Span)?

    public init() {}

    /// Begins again, as when the list changes or the app is left: what's on screen counts from now.
    public mutating func reset(nowMs: Int64) {
        seen = [:]
        last?.at = nowMs
    }

    /// `rows`: the posts laid out now, in the list's own space, as `screen` is.
    public mutating func step(rows: [String: Span], screen: Span, nowMs: Int64) -> [String] {
        // Nothing says so when rows come on screen without a scroll, so those there before this one count from then.
        if let last { see(rows, on: last.screen, at: last.at) }
        last = (nowMs, screen)
        var passed: [String] = []
        for (id, was) in seen {
            let row = rows[id] ?? was.row
            if row.upperBound <= screen.lowerBound {
                if nowMs - was.since >= Self.minMs { passed.append(id) }
                seen[id] = nil
            } else if row.lowerBound >= screen.upperBound {
                seen[id] = nil
            } else {
                seen[id]?.row = row
            }
        }
        see(rows, on: screen, at: nowMs)
        return passed
    }

    /// A post is seen with 40% of it on screen, or for one taller than the screen when it takes up half of that.
    private mutating func see(_ rows: [String: Span], on screen: Span, at ms: Int64) {
        for (id, row) in rows where seen[id] == nil {
            let height = row.upperBound - row.lowerBound
            let shown = min(row.upperBound, screen.upperBound) - max(row.lowerBound, screen.lowerBound)
            if height > 0, shown > 0, shown >= min(height * 0.4, (screen.upperBound - screen.lowerBound) * 0.5) {
                seen[id] = Seen(since: ms, row: row)
            }
        }
    }
}
