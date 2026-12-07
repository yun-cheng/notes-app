import Foundation

/// Which chat events in a vault can trigger a notification.
public enum NotifyMode: String, Codable, Sendable, CaseIterable {
    case all, replies, off

    public var label: String {
        switch self {
        case .all: "All messages"
        case .replies: "Replies to me"
        case .off: "Off"
        }
    }
}

/// Recurring quiet hours in local time (HH:MM, 24-hour). `start > end` wraps across midnight (e.g. 22:00–08:00).
public struct QuietSchedule: Codable, Sendable, Hashable {
    public var start: String
    public var end: String
    /// Days of week (0 = Sunday .. 6 = Saturday). Nil or empty means every day.
    public var days: [Int]?

    public init(start: String, end: String, days: [Int]? = nil) {
        self.start = start
        self.end = end
        if let days {
            let clean = Array(Set(days.filter { (0...6).contains($0) })).sorted()
            self.days = (clean.isEmpty || clean.count == 7) ? nil : clean
        } else {
            self.days = nil
        }
    }

    public func isQuiet(at now: Date = Date(), timeZone: TimeZone = .current) -> Bool {
        guard let s = Self.minutesOf(start), let e = Self.minutesOf(end), s != e else { return false }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let comps = cal.dateComponents([.weekday, .hour, .minute], from: now)
        // Gregorian Calendar.weekday is 1 (Sun) .. 7 (Sat); convert to 0..6.
        let weekday = ((comps.weekday ?? 1) - 1 + 7) % 7
        let minutes = (comps.hour ?? 0) * 60 + (comps.minute ?? 0)
        if s < e {
            if let days, !days.isEmpty, !days.contains(weekday) { return false }
            return minutes >= s && minutes < e
        }
        if minutes >= s { return days == nil || days!.isEmpty || days!.contains(weekday) }
        if minutes < e {
            let yesterday = (weekday + 6) % 7
            return days == nil || days!.isEmpty || days!.contains(yesterday)
        }
        return false
    }

    private static func minutesOf(_ hhmm: String) -> Int? {
        let parts = hhmm.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2, (0..<24).contains(parts[0]), (0..<60).contains(parts[1]) else { return nil }
        return parts[0] * 60 + parts[1]
    }
}

/// One member's notification settings for a single vault.
public struct VaultNotify: Codable, Sendable, Hashable {
    public var mode: NotifyMode?
    /// Minimum seconds between notifications for this vault (0 = every message).
    public var throttleSeconds: Int?
    /// Temporary silence until this UTC epoch millisecond timestamp.
    public var mutedUntil: Int64?
    /// Recurring quiet hours schedule.
    public var quiet: QuietSchedule?
    /// Preferred IANA time zone for evaluating `quiet`.
    public var timeZone: String?

    public init(mode: NotifyMode? = nil, throttleSeconds: Int? = nil, mutedUntil: Int64? = nil, quiet: QuietSchedule? = nil, timeZone: String? = nil) {
        // Keep explicit `.all` too: nil means follow the account's `notify_default`.
        self.mode = mode
        self.throttleSeconds = (throttleSeconds ?? 0) > 0 ? throttleSeconds : nil
        self.mutedUntil = (mutedUntil ?? 0) > 0 ? mutedUntil : nil
        self.quiet = quiet
        self.timeZone = timeZone
    }

    public static let throttleOptions: [(seconds: Int, label: String)] = [
        (0, "Every message"),
        (30, "At most every 30s"),
        (60, "At most every 1 min"),
        (300, "At most every 5 min"),
        (900, "At most every 15 min"),
        (3600, "At most every 1 hour"),
    ]

    public static let muteDurations: [(label: String, ms: Int64)] = [
        ("15 min", 15 * 60_000),
        ("1 hour", 60 * 60_000),
        ("8 hours", 8 * 60 * 60_000),
        ("24 hours", 24 * 60 * 60_000),
        ("1 week", 7 * 24 * 60 * 60_000),
    ]

    public var isDefault: Bool {
        mode == nil && (throttleSeconds ?? 0) == 0 && (mutedUntil ?? 0) == 0 && quiet == nil
    }

    public func effectiveMode(_ fallback: NotifyMode = .all) -> NotifyMode {
        mode ?? fallback
    }

    public var normalized: VaultNotify? {
        let cleaned = VaultNotify(mode: mode, throttleSeconds: throttleSeconds, mutedUntil: mutedUntil, quiet: quiet, timeZone: quiet != nil ? (timeZone ?? TimeZone.current.identifier) : nil)
        return cleaned.isDefault ? nil : cleaned
    }

    private func resolvedTimeZone(_ fallback: TimeZone) -> TimeZone {
        timeZone.flatMap(TimeZone.init(identifier:)) ?? fallback
    }

    public func isMuted(at now: Date = Date(), timeZone fallback: TimeZone = .current, defaultMode: NotifyMode = .all) -> Bool {
        if effectiveMode(defaultMode) == .off { return true }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        if let until = mutedUntil, until > nowMs { return true }
        if let quiet, quiet.isQuiet(at: now, timeZone: resolvedTimeZone(fallback)) { return true }
        return false
    }

    public func shouldNotify(isReplyToMe: Bool, lastNotifiedAt: Int64?, at now: Date = Date(), timeZone fallback: TimeZone = .current, defaultMode: NotifyMode = .all) -> Bool {
        let resolved = effectiveMode(defaultMode)
        if resolved == .replies && !isReplyToMe { return false }
        if isMuted(at: now, timeZone: fallback, defaultMode: defaultMode) { return false }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        if let throttle = throttleSeconds, throttle > 0, let last = lastNotifiedAt, nowMs - last < Int64(throttle) * 1000 {
            return false
        }
        return true
    }

    public func describe(at now: Date = Date(), timeZone fallback: TimeZone = .current, defaultMode: NotifyMode = .all) -> String {
        let resolved = effectiveMode(defaultMode)
        if resolved == .off { return "Off" }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        if let until = mutedUntil, until > nowMs {
            let target = Date(timeIntervalSince1970: Double(until) / 1000)
            let sameDay = Calendar.current.isDate(target, inSameDayAs: now)
            let formatted = sameDay
                ? target.formatted(date: .omitted, time: .shortened)
                : target.formatted(.dateTime.month(.abbreviated).day().hour().minute())
            return "Muted until \(formatted)"
        }
        var parts = [resolved.label]
        if let sec = throttleSeconds, sec > 0 {
            let span = sec >= 3600 ? "\(sec / 3600)h" : sec >= 60 ? "\(sec / 60)m" : "\(sec)s"
            parts.append("every \(span)")
        }
        if let quiet {
            let tz = resolvedTimeZone(fallback)
            parts.append(quiet.isQuiet(at: now, timeZone: tz) ? "Quiet until \(quiet.end)" : "Quiet \(quiet.start)–\(quiet.end)")
        }
        return parts.joined(separator: " · ")
    }
}
