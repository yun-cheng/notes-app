import Foundation

/// Account-level reciprocal chat privacy toggles and custom profile avatar (`GET/PUT /api/account/privacy`, `PUT /api/account/avatar`).
public struct ChatPrivacy: Codable, Sendable, Equatable {
    public var shareOnline: Bool
    public var shareRead: Bool
    /// Custom user avatar (small resized `data:image/...` URL or short emoji), or `nil` for Google photo / default initial.
    public var avatar: String?
    public var googlePicture: String?

    public init(shareOnline: Bool = true, shareRead: Bool = true, avatar: String? = nil, googlePicture: String? = nil) {
        self.shareOnline = shareOnline
        self.shareRead = shareRead
        self.avatar = avatar
        self.googlePicture = googlePicture
    }

    /// Effective avatar shown for the account (custom avatar overrides Google photo).
    public var effectivePicture: String? { avatar ?? googlePicture }
}

/// One member's live presence and read watermark in an open shared space (`GET /api/vaults/:id/presence`).
public struct SpaceMemberPresence: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var picture: String?
    public var anonymous: Bool?
    public var isYou: Bool?
    /// `nil` when online status is hidden by either side's privacy toggle.
    public var online: Bool?
    /// Epoch ms of last activity, or `nil` when hidden/unknown.
    public var lastSeenAt: Int64?
    /// Monotonic read watermark (epoch ms), or `nil` when hidden or unread.
    public var readAt: Int64?

    public init(
        id: String,
        name: String,
        picture: String? = nil,
        anonymous: Bool? = nil,
        isYou: Bool? = nil,
        online: Bool? = nil,
        lastSeenAt: Int64? = nil,
        readAt: Int64? = nil
    ) {
        self.id = id
        self.name = name
        self.picture = picture
        self.anonymous = anonymous
        self.isYou = isYou
        self.online = online
        self.lastSeenAt = lastSeenAt
        self.readAt = readAt
    }
}

/// Someone currently typing in a shared space.
public struct SpaceTypingUser: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// Live presence, read receipts, and active typers for an open shared space.
public struct SpacePresenceResponse: Codable, Sendable, Equatable {
    public var shareOnline: Bool
    public var shareRead: Bool
    public var members: [SpaceMemberPresence]
    public var typing: [SpaceTypingUser]

    public init(
        shareOnline: Bool = true,
        shareRead: Bool = true,
        members: [SpaceMemberPresence] = [],
        typing: [SpaceTypingUser] = []
    ) {
        self.shareOnline = shareOnline
        self.shareRead = shareRead
        self.members = members
        self.typing = typing
    }
}

/// Shared spaces where at least one other member is currently online (`GET /api/presence/online`).
public struct OnlineSpacesResponse: Codable, Sendable, Equatable {
    public var onlineVaultIds: [String]
    public var shareOnline: Bool

    public init(onlineVaultIds: [String] = [], shareOnline: Bool = true) {
        self.onlineVaultIds = onlineVaultIds
        self.shareOnline = shareOnline
    }
}

// MARK: - Telegram Live Presence Models

public enum TelegramOnlineStatus: String, Codable, Sendable, Equatable {
    case online
    case offline
    case recently
    case withinWeek = "within_week"
    case withinMonth = "within_month"
    case longTimeAgo = "long_time_ago"
    case bot
}

public enum TelegramTypingAction: String, Codable, Sendable, Equatable {
    case typing
    case recording
    case uploading
}

public struct TelegramTypingEntry: Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var action: TelegramTypingAction
    public var until: Int64

    public init(id: String, name: String, action: TelegramTypingAction = .typing, until: Int64) {
        self.id = id
        self.name = name
        self.action = action
        self.until = until
    }
}

public struct TelegramChatPresence: Sendable, Equatable {
    public var peerId: Int64
    public var readOutboxMaxId: Int64
    public var status: TelegramOnlineStatus?
    public var lastOnlineAt: Int64?
    public var nextOfflineAt: Int64?
    public var avatarData: Data?
    public var typing: [TelegramTypingEntry]

    public init(
        peerId: Int64 = 0,
        readOutboxMaxId: Int64 = 0,
        status: TelegramOnlineStatus? = nil,
        lastOnlineAt: Int64? = nil,
        nextOfflineAt: Int64? = nil,
        avatarData: Data? = nil,
        typing: [TelegramTypingEntry] = []
    ) {
        self.peerId = peerId
        self.readOutboxMaxId = readOutboxMaxId
        self.status = status
        self.lastOnlineAt = lastOnlineAt
        self.nextOfflineAt = nextOfflineAt
        self.avatarData = avatarData
        self.typing = typing
    }
}

// MARK: - Formatting & Helpers

public enum Presence {
    /// Max custom avatar data URL length accepted by the server (64 KB).
    public static let maxAvatarBytes = 65_536

    public static let avatarEmojiPresets: [String] = [
        "🦊", "🐱", "🐶", "🐼", "🦉", "🐸", "🦋", "🐙",
        "🌟", "🌈", "🔥", "🍀", "☕️", "🎧", "🎨", "🚀",
    ]

    public static let spaceIconPresets: [String] = [
        "💬", "🏠", "💼", "✈️", "📸", "🍳", "📚", "🎵",
        "🏃", "💡", "🎯", "🌿", "❤️", "⭐️", "🎉", "🛠️",
    ]

    /// Whether `src` is an image URL or inline data URL rather than a short emoji/icon string.
    public static func isImageAvatar(_ src: String?) -> Bool {
        guard let src, !src.isEmpty else { return false }
        return src.hasPrefix("http://") || src.hasPrefix("https://") || src.hasPrefix("data:image/")
    }

    /// Whether `authorId` belongs to the signed-in user in `vault` (accounting for anonymous space aliases).
    public static func isOwnAuthor(_ authorId: String?, accountId: String, vault: Vault? = nil) -> Bool {
        guard let authorId, !authorId.isEmpty else { return true }
        if authorId == accountId { return true }
        if let aliasId = vault?.my_alias_id, !aliasId.isEmpty, authorId == aliasId { return true }
        return false
    }

    /// Human-friendly "Last seen …" string for a 1-on-1 chat header.
    public static func formatLastSeen(
        _ ts: Int64?,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        calendar: Calendar = .current
    ) -> String {
        guard let ts, ts > 0 else { return "" }
        let diff = max(0, now - ts)
        if diff < 60_000 { return "Last seen just now" }
        if diff < 3_600_000 { return "Last seen \(diff / 60_000)m ago" }
        if diff < 86_400_000 { return "Last seen \(diff / 3_600_000)h ago" }
        let then = Date(timeIntervalSince1970: TimeInterval(ts) / 1000)
        let cur = Date(timeIntervalSince1970: TimeInterval(now) / 1000)
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: cur),
           calendar.isDate(then, inSameDayAs: yesterday) {
            return "Last seen yesterday"
        }
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate("MMM d")
        return "Last seen \(formatter.string(from: then))"
    }

    /// Non-self space members who have read up to or past `createdAt`.
    public static func seenBy(createdAt: Int64, members: [SpaceMemberPresence]) -> [SpaceMemberPresence] {
        members.filter { m in
            m.isYou != true && (m.readAt.map { $0 >= createdAt } ?? false)
        }
    }

    /// Formats the "Seen by …" label shown on read-receipt tooltips and entry menus.
    public static func formatSeenBy(_ readers: [SpaceMemberPresence]) -> String {
        formatSeenByNames(readers.map(\.name))
    }

    public static func formatSeenByNames(_ names: [String]) -> String {
        switch names.count {
        case 0: return ""
        case 1: return "Seen by \(names[0])"
        case 2: return "Seen by \(names[0]) and \(names[1])"
        default:
            let rest = names.count - 2
            return "Seen by \(names[0]), \(names[1]) and \(rest) \(rest == 1 ? "other" : "others")"
        }
    }

    /// Formats the live typing indicator bar above the composer.
    public static func formatTyping(_ typing: [SpaceTypingUser]) -> String {
        switch typing.count {
        case 0: return ""
        case 1: return "\(typing[0].name) is typing…"
        case 2: return "\(typing[0].name) and \(typing[1].name) are typing…"
        default:
            let rest = typing.count - 2
            return "\(typing[0].name), \(typing[1].name) and \(rest) \(rest == 1 ? "other" : "others") are typing…"
        }
    }

    /// Header presence subtitle for a shared space ("Online", "Last seen …", "N online · M members", or "M members").
    public static func sharedHeaderSubtitle(
        vault: Vault,
        presence: SpacePresenceResponse?,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> (label: String, online: Bool)? {
        let total = vault.members ?? 1
        guard total > 1 else { return nil }
        let others = presence?.members.filter { $0.isYou != true } ?? []
        if total == 2, others.count == 1 {
            let peer = others[0]
            if peer.online == true { return ("Online", true) }
            let last = formatLastSeen(peer.lastSeenAt, now: now)
            if !last.isEmpty { return (last, false) }
        }
        let onlineCount = others.filter { $0.online == true }.count
        if onlineCount > 0 { return ("\(onlineCount) online · \(total) members", true) }
        return ("\(total) members", false)
    }

    /// Whether a Telegram 1-on-1 peer is currently online.
    public static func isTelegramOnline(
        _ p: TelegramChatPresence?,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> Bool {
        guard let p, p.status == .online else { return false }
        if let exp = p.nextOfflineAt { return exp > now }
        return true
    }

    /// Human-friendly header subtitle for a linked Telegram 1-on-1 chat.
    public static func formatTelegramStatus(
        _ p: TelegramChatPresence?,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> (label: String, online: Bool) {
        guard let p, let status = p.status else { return ("", false) }
        switch status {
        case .online:
            if let exp = p.nextOfflineAt, exp <= now {
                return (formatLastSeen(exp, now: now), false)
            }
            return ("Online", true)
        case .offline:
            return (formatLastSeen(p.lastOnlineAt, now: now), false)
        case .recently:
            return ("Last seen recently", false)
        case .withinWeek:
            return ("Last seen within a week", false)
        case .withinMonth:
            return ("Last seen within a month", false)
        case .longTimeAgo:
            return ("Last seen a long time ago", false)
        case .bot:
            return ("Bot", false)
        }
    }

    /// Formats the live typing/recording/uploading indicator bar for a linked Telegram chat.
    public static func formatTelegramTyping(_ typing: [TelegramTypingEntry]) -> String {
        switch typing.count {
        case 0: return ""
        case 1:
            let t = typing[0]
            switch t.action {
            case .recording: return "\(t.name) is recording a voice message…"
            case .uploading: return "\(t.name) is sending media…"
            case .typing: return "\(t.name) is typing…"
            }
        case 2:
            return "\(typing[0].name) and \(typing[1].name) are typing…"
        default:
            let rest = typing.count - 2
            return "\(typing[0].name), \(typing[1].name) and \(rest) \(rest == 1 ? "other" : "others") are typing…"
        }
    }
}
