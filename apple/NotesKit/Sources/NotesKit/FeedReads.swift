import Foundation

/// A feed post read, or marked unread again, as a device sends it (`PUT /api/feeds/reads`) and gets others' back.
/// Mirrors the web's `FeedReadChange`.
public struct FeedReadChange: Codable, Sendable, Equatable {
    public let cardId: String
    /// When it was: the latest wins, whichever device's reaches the server last.
    public let at: Int64
    public let read: Bool

    public init(cardId: String, at: Int64, read: Bool) {
        self.cardId = cardId
        self.at = at
        self.read = read
    }
}

/// Which feed posts an account has read, and when, kept on the device. Mirrors the web's `feedReadState.ts`.
public struct FeedReadTracker: Sendable, Equatable {
    public static let maxEntries = 2000
    /// The post read last isn't read again this soon: a view drawn twice marks it twice.
    static let reReadMinMs: Int64 = 1000
    /// The server's time for what was read here differs a little by the request's time on its way.
    static let sameTimeMs: Int64 = 2000
    public private(set) var times: [String: Int64]

    public init(times: [String: Int64] = [:]) {
        self.times = times
    }

    public func isRead(_ cardId: String) -> Bool {
        times[cardId] != nil
    }

    public func readAt(_ cardId: String) -> Int64? {
        times[cardId]
    }

    /// Marks a post read, or read again. Returns what to send, or nil when it was only just read.
    public mutating func markRead(_ cardId: String, nowMs: Int64) -> FeedReadChange? {
        guard !cardId.isEmpty else { return nil }
        let latest = times.values.max() ?? 0
        // A time far ahead of this clock came from another device's, and isn't followed.
        let recent = times.values.filter { $0 <= nowMs + 10_000 }.max() ?? 0
        let at = max(nowMs, recent + 1)
        if let before = times[cardId], before == latest, abs(at - before) < Self.reReadMinMs { return nil }
        times[cardId] = at
        trim()
        return FeedReadChange(cardId: cardId, at: at, read: true)
    }

    /// Marks a post unread. Returns what to send, or nil when it wasn't read.
    public mutating func markUnread(_ cardId: String, nowMs: Int64) -> FeedReadChange? {
        guard let readAt = times.removeValue(forKey: cardId) else { return nil }
        // After the reading it takes back, even if that was stamped a moment ahead.
        return FeedReadChange(cardId: cardId, at: max(nowMs, readAt + 1), read: false)
    }

    /// Takes in what the server has, which has already settled on the latest action on each post, unless one done here
    /// since is still to be sent (`pending`). Returns which posts became read or unread.
    public mutating func applyRemote(_ reads: [FeedReadChange], pending: Set<String>) -> (read: Set<String>, unread: Set<String>) {
        var next = times
        var becameRead = Set<String>()
        var becameUnread = Set<String>()
        for change in reads where !pending.contains(change.cardId) {
            let here = next[change.cardId]
            if change.read {
                if let here, abs(here - change.at) < Self.sameTimeMs { continue }
                next[change.cardId] = change.at
                if here == nil { becameRead.insert(change.cardId) }
            } else if here != nil {
                next[change.cardId] = nil
                becameUnread.insert(change.cardId)
            }
        }
        if next != times {
            times = next
            trim()
        }
        return (becameRead, becameUnread)
    }

    private mutating func trim() {
        guard times.count > Self.maxEntries else { return }
        for (id, _) in times.sorted(by: { $0.value < $1.value }).prefix(times.count - Self.maxEntries) {
            times[id] = nil
        }
    }
}

/// What was read or marked unread here and is still to be sent, and how far the server's answers have been taken in.
public struct FeedReadOutbox: Codable, Sendable, Equatable {
    /// The most posts one request may hold (`MAX_READS_PER_REQUEST`).
    public static let batchSize = 500
    /// How far back a device's first send goes: a feed shows little that's older, and each post sent is a write.
    static let firstSendMs: Int64 = 30 * 86_400_000
    /// Asked for again from a little before the last answer, in case two of the server's clocks disagree.
    static let overlapMs: Int64 = 60_000

    public private(set) var pending: [String: FeedReadChange] = [:]
    /// The `at` of the server's last answer; nil until this device first syncs its read status.
    public private(set) var cursor: Int64?

    public init() {}

    public var pendingIds: Set<String> { Set(pending.keys) }
    public var waiting: [FeedReadChange] { pending.values.sorted { ($0.at, $0.cardId) < ($1.at, $1.cardId) } }
    public var since: Int64 { max(0, (cursor ?? 0) - Self.overlapMs) }

    public mutating func queue(_ change: FeedReadChange) {
        pending[change.cardId] = change
    }

    /// Before this device's first sync: what was read here before read status was synced goes up too.
    public mutating func startIfNeeded(times: [String: Int64], nowMs: Int64) {
        guard cursor == nil else { return }
        for (cardId, at) in times where at > nowMs - Self.firstSendMs && pending[cardId] == nil {
            pending[cardId] = FeedReadChange(cardId: cardId, at: at, read: true)
        }
    }

    /// The server has these. One changed again while it was sending is still to send.
    public mutating func sent(_ batch: [FeedReadChange]) {
        for change in batch where pending[change.cardId] == change { pending[change.cardId] = nil }
    }

    public mutating func received(at: Int64) {
        cursor = max(cursor ?? 0, at)
    }
}
