import Foundation

/// The stored and synced shape of a card. `payload` is opaque to the server: JSON, or `e1:` ciphertext.
public struct CardRecord: Codable, Sendable, Hashable {
    public var id: String
    public var vault_id: String
    public var updated_at: Int64
    public var deleted: Bool
    public var seq: Int64
    public var payload: String
    public var expires_at: Int64?
    public var silent: Bool?

    public init(id: String, vault_id: String, updated_at: Int64, deleted: Bool, seq: Int64, payload: String, expires_at: Int64? = nil, silent: Bool? = nil) {
        self.id = id
        self.vault_id = vault_id
        self.updated_at = updated_at
        self.deleted = deleted
        self.seq = seq
        self.payload = payload
        self.expires_at = expires_at
        self.silent = silent
    }
}

public struct Vault: Codable, Sendable, Hashable, Identifiable {
    public enum Lock: String, Codable, Sendable { case none, pin }
    public enum AIAccess: String, Codable, Sendable, CaseIterable {
        case off, read, write
        public var label: String {
            switch self {
            case .off: "Off"
            case .read: "Read"
            case .write: "Read and write"
            }
        }
    }
    public enum AIAccessSetting: String, Codable, Sendable, CaseIterable {
        case `default`, off, read, write
    }
    public enum Role: String, Codable, Sendable { case owner, admin, editor, viewer }

    public struct TelegramMeta: Codable, Sendable, Hashable {
        public var chat: String
        public var me: String?
        public var saved: Bool?
        public var personal: Bool?

        public init(chat: String, me: String? = nil, saved: Bool? = nil, personal: Bool? = nil) {
            self.chat = chat
            self.me = me
            self.saved = saved == true ? true : nil
            self.personal = personal
        }
    }

    public struct WhatsAppMeta: Codable, Sendable, Hashable {
        public var chat: String
        public var me: String?
        public var personal: Bool?

        public init(chat: String, me: String? = nil, personal: Bool? = nil) {
            self.chat = chat
            self.me = me
            self.personal = personal
        }
    }

    private struct DynamicCodingKey: CodingKey {
        let stringValue: String
        let intValue: Int?
        init?(stringValue: String) {
            self.stringValue = stringValue
            self.intValue = nil
        }
        init?(intValue: Int) {
            self.stringValue = String(intValue)
            self.intValue = intValue
        }
    }

    public struct FeedSettings: Codable, Sendable, Hashable {
        /// Explicit marker for a dedicated read-only Feed Space (true only, omitted when false).
        public var enabled: Bool?
        /// Default view when opening this Feed Space (`"latest"` when persisted; `"for-you"` / nil omitted).
        public var defaultMode: String?
        /// Auto-prune old feed posts after N days (`1...365`; nil/0 = keep forever).
        public var retentionDays: Int?
        public var mutedKeywords: [String]?
        public var mutedAuthors: [String]?
        public var calmMode: Bool?
        /// Followed Dcard forum aliases (max 8).
        public var dcardBoards: [String]?
        /// Posts per Dcard board during background sync (`5...40`; default 20 omitted).
        public var dcardPostsPerBoard: Int?
        /// Dcard background auto-sync interval in minutes (`30`, `60`, `180`; 0/nil omitted).
        public var dcardAutoSyncMinutes: Int?
        /// Dcard hot-post background prefetch limit (`0` or `30`; default 10 omitted).
        public var dcardHotPrefetchLimit: Int?
        /// Canonical board/source keys marked as sensitive (hidden by default across streams, previews, search, and unread badges).
        public var sensitiveSources: [String]?
        /// Optional per-space AI summary language override (`"auto"` = match each post's language, or canonical BCP-47 like `"zh-Hant"`/`"en"`; nil = inherit account default).
        public var summaryLang: String?
        /// Unknown JSON keys preserved across Codable round-trips so newer Web/server fields are never dropped.
        public var extra: [String: JSONValue]

        public static let allowedDcardAutoSyncMinutes: Set<Int> = [0, 30, 60, 180]
        public static let allowedDcardHotPrefetchLimits: Set<Int> = [0, 10, 30]
        public static let maxSensitiveSources = 50

        private enum CodingKeys: String, CodingKey, CaseIterable {
            case enabled, defaultMode, retentionDays, mutedKeywords, mutedAuthors, calmMode
            case dcardBoards, dcardPostsPerBoard, dcardAutoSyncMinutes, dcardHotPrefetchLimit, sensitiveSources, summaryLang
        }

        private static let knownKeyNames: Set<String> = Set(CodingKeys.allCases.map(\.stringValue))

        public init(
            enabled: Bool? = nil,
            defaultMode: String? = nil,
            retentionDays: Int? = nil,
            mutedKeywords: [String]? = nil,
            mutedAuthors: [String]? = nil,
            calmMode: Bool? = nil,
            dcardBoards: [String]? = nil,
            dcardPostsPerBoard: Int? = nil,
            dcardAutoSyncMinutes: Int? = nil,
            dcardHotPrefetchLimit: Int? = nil,
            sensitiveSources: [String]? = nil,
            summaryLang: String? = nil,
            extra: [String: JSONValue] = [:]
        ) {
            self.enabled = enabled == true ? true : nil
            let cleanMode = defaultMode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            self.defaultMode = cleanMode == "latest" ? "latest" : nil
            if let r = retentionDays, (1...365).contains(r) {
                self.retentionDays = r
            } else {
                self.retentionDays = nil
            }
            self.mutedKeywords = Self.normalizeMutedList(mutedKeywords, stripAt: false)
            self.mutedAuthors = Self.normalizeMutedList(mutedAuthors, stripAt: true)
            self.calmMode = calmMode == true ? true : nil
            if let boards = dcardBoards {
                let normalized = DcardFeeds.normalizeBoardList(boards)
                self.dcardBoards = normalized.isEmpty ? nil : normalized
            } else {
                self.dcardBoards = nil
            }
            if let per = dcardPostsPerBoard, (5...40).contains(per), per != 20 {
                self.dcardPostsPerBoard = per
            } else {
                self.dcardPostsPerBoard = nil
            }
            if let syncMin = dcardAutoSyncMinutes, syncMin > 0, Self.allowedDcardAutoSyncMinutes.contains(syncMin) {
                self.dcardAutoSyncMinutes = syncMin
            } else {
                self.dcardAutoSyncMinutes = nil
            }
            if let hot = dcardHotPrefetchLimit, Self.allowedDcardHotPrefetchLimits.contains(hot), hot != 10 {
                self.dcardHotPrefetchLimit = hot
            } else {
                self.dcardHotPrefetchLimit = nil
            }
            if let sens = sensitiveSources {
                let normalized = FeedDigest.normalizeSensitiveSources(sens)
                self.sensitiveSources = normalized.isEmpty ? nil : normalized
            } else {
                self.sensitiveSources = nil
            }
            let canonLang = FeedDigest.canonicalFeedLang(summaryLang)
            self.summaryLang = canonLang.isEmpty ? nil : canonLang
            self.extra = extra.filter { !Self.knownKeyNames.contains($0.key) }
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled)
            let defaultMode = try c.decodeIfPresent(String.self, forKey: .defaultMode)
            let retentionDays = try c.decodeIfPresent(Int.self, forKey: .retentionDays)
            let mutedKeywords = try c.decodeIfPresent([String].self, forKey: .mutedKeywords)
            let mutedAuthors = try c.decodeIfPresent([String].self, forKey: .mutedAuthors)
            let calmMode = try c.decodeIfPresent(Bool.self, forKey: .calmMode)
            let dcardBoards = try c.decodeIfPresent([String].self, forKey: .dcardBoards)
            let dcardPostsPerBoard = try c.decodeIfPresent(Int.self, forKey: .dcardPostsPerBoard)
            let dcardAutoSyncMinutes = try c.decodeIfPresent(Int.self, forKey: .dcardAutoSyncMinutes)
            let dcardHotPrefetchLimit = try c.decodeIfPresent(Int.self, forKey: .dcardHotPrefetchLimit)
            let sensitiveSources = try c.decodeIfPresent([String].self, forKey: .sensitiveSources)
            let summaryLang = try c.decodeIfPresent(String.self, forKey: .summaryLang)
            var extra: [String: JSONValue] = [:]
            if let dyn = try? decoder.container(keyedBy: DynamicCodingKey.self) {
                for key in dyn.allKeys where !Self.knownKeyNames.contains(key.stringValue) {
                    if let val = try? dyn.decode(JSONValue.self, forKey: key) {
                        extra[key.stringValue] = val
                    }
                }
            }
            self.init(
                enabled: enabled,
                defaultMode: defaultMode,
                retentionDays: retentionDays,
                mutedKeywords: mutedKeywords,
                mutedAuthors: mutedAuthors,
                calmMode: calmMode,
                dcardBoards: dcardBoards,
                dcardPostsPerBoard: dcardPostsPerBoard,
                dcardAutoSyncMinutes: dcardAutoSyncMinutes,
                dcardHotPrefetchLimit: dcardHotPrefetchLimit,
                sensitiveSources: sensitiveSources,
                summaryLang: summaryLang,
                extra: extra
            )
        }

        public func encode(to encoder: Encoder) throws {
            if !extra.isEmpty {
                var dyn = encoder.container(keyedBy: DynamicCodingKey.self)
                for (k, v) in extra where !Self.knownKeyNames.contains(k) {
                    if let key = DynamicCodingKey(stringValue: k) {
                        try dyn.encode(v, forKey: key)
                    }
                }
            }
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encodeIfPresent(enabled, forKey: .enabled)
            try c.encodeIfPresent(defaultMode, forKey: .defaultMode)
            try c.encodeIfPresent(retentionDays, forKey: .retentionDays)
            try c.encodeIfPresent(mutedKeywords, forKey: .mutedKeywords)
            try c.encodeIfPresent(mutedAuthors, forKey: .mutedAuthors)
            try c.encodeIfPresent(calmMode, forKey: .calmMode)
            try c.encodeIfPresent(dcardBoards, forKey: .dcardBoards)
            try c.encodeIfPresent(dcardPostsPerBoard, forKey: .dcardPostsPerBoard)
            try c.encodeIfPresent(dcardAutoSyncMinutes, forKey: .dcardAutoSyncMinutes)
            try c.encodeIfPresent(dcardHotPrefetchLimit, forKey: .dcardHotPrefetchLimit)
            try c.encodeIfPresent(sensitiveSources, forKey: .sensitiveSources)
            try c.encodeIfPresent(summaryLang, forKey: .summaryLang)
        }

        private static func normalizeMutedList(_ raw: [String]?, stripAt: Bool) -> [String]? {
            guard let raw else { return nil }
            var seen = Set<String>()
            var out: [String] = []
            for item in raw {
                var clean = item.trimmingCharacters(in: .whitespacesAndNewlines)
                if stripAt {
                    while clean.hasPrefix("@") { clean.removeFirst() }
                    clean = clean.trimmingCharacters(in: .whitespacesAndNewlines)
                }
                guard !clean.isEmpty, clean.count <= 64 else { continue }
                let key = clean.lowercased()
                if seen.insert(key).inserted {
                    out.append(clean)
                    if out.count >= 50 { break }
                }
            }
            return out.isEmpty ? nil : out
        }

        public var normalized: FeedSettings? {
            let f = FeedSettings(
                enabled: enabled,
                defaultMode: defaultMode,
                retentionDays: retentionDays,
                mutedKeywords: mutedKeywords,
                mutedAuthors: mutedAuthors,
                calmMode: calmMode,
                dcardBoards: dcardBoards,
                dcardPostsPerBoard: dcardPostsPerBoard,
                dcardAutoSyncMinutes: dcardAutoSyncMinutes,
                dcardHotPrefetchLimit: dcardHotPrefetchLimit,
                sensitiveSources: sensitiveSources,
                summaryLang: summaryLang,
                extra: extra
            )
            return f == FeedSettings() ? nil : f
        }
    }

    /// Admin-controlled settings for a shared vault / chat room (and space defaults).
    public struct ChatSettings: Codable, Sendable, Hashable {
        public var description: String?
        /// Optional custom emoji/icon badge for the space (shown in sidebar and header).
        public var icon: String?
        /// Which layout opens first when opening this space (`nil` or `"list"` means List).
        public var defaultLayout: String?
        public var onlyAdminsPost: Bool?
        public var onlyAdminsPin: Bool?
        public var slowModeSeconds: Int?
        /// Seconds before new entries in this space automatically expire and delete (nil = off).
        public var autoDeleteSeconds: Int?
        /// Days a done todo is left unchanged before it moves to the Archive.
        public var archiveDoneDays: Int?
        /// Whether everyone in a shared space sees where photos were taken.
        public var sharePlaces: Bool?
        /// Present when this space holds an imported or live-synced Telegram chat.
        public var telegram: TelegramMeta?
        /// Present when this space holds an imported WhatsApp chat.
        public var whatsapp: WhatsAppMeta?
        /// Feed-Linked Space reader preferences (`calmMode`, retention, soft-mute mufflers, sensitive boards).
        public var feed: FeedSettings?
        /// Unknown JSON keys preserved across Codable round-trips so newer Web/server fields are never dropped.
        public var extra: [String: JSONValue]

        private enum CodingKeys: String, CodingKey, CaseIterable {
            case description, icon, defaultLayout, onlyAdminsPost, onlyAdminsPin
            case slowModeSeconds, autoDeleteSeconds, archiveDoneDays, sharePlaces
            case telegram, whatsapp, feed
        }

        private static let knownKeyNames: Set<String> = Set(CodingKeys.allCases.map(\.stringValue))

        public init(
            description: String? = nil, icon: String? = nil, defaultLayout: String? = nil, onlyAdminsPost: Bool? = nil, onlyAdminsPin: Bool? = nil,
            slowModeSeconds: Int? = nil, autoDeleteSeconds: Int? = nil, archiveDoneDays: Int? = nil, sharePlaces: Bool? = nil, telegram: TelegramMeta? = nil, whatsapp: WhatsAppMeta? = nil, feed: FeedSettings? = nil,
            extra: [String: JSONValue] = [:]
        ) {
            let trimmed = description?.trimmingCharacters(in: .whitespacesAndNewlines)
            self.description = trimmed?.isEmpty == false ? trimmed : nil
            let cleanIcon = icon?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let cleanIcon, !cleanIcon.isEmpty, cleanIcon.count <= 16 {
                self.icon = cleanIcon
            } else {
                self.icon = nil
            }
            self.defaultLayout = (defaultLayout == nil || defaultLayout == "list") ? nil : defaultLayout
            self.onlyAdminsPost = onlyAdminsPost == true ? true : nil
            self.onlyAdminsPin = onlyAdminsPin == true ? true : nil
            self.slowModeSeconds = (slowModeSeconds ?? 0) > 0 ? slowModeSeconds : nil
            self.autoDeleteSeconds = (autoDeleteSeconds ?? 0) > 0 ? autoDeleteSeconds : nil
            self.archiveDoneDays = (archiveDoneDays ?? 0) > 0 ? archiveDoneDays : nil
            self.sharePlaces = sharePlaces == true ? true : nil
            self.telegram = telegram
            self.whatsapp = whatsapp
            self.feed = feed?.normalized
            self.extra = extra.filter { !Self.knownKeyNames.contains($0.key) }
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let description = try c.decodeIfPresent(String.self, forKey: .description)
            let icon = try c.decodeIfPresent(String.self, forKey: .icon)
            let defaultLayout = try c.decodeIfPresent(String.self, forKey: .defaultLayout)
            let onlyAdminsPost = try c.decodeIfPresent(Bool.self, forKey: .onlyAdminsPost)
            let onlyAdminsPin = try c.decodeIfPresent(Bool.self, forKey: .onlyAdminsPin)
            let slowModeSeconds = try c.decodeIfPresent(Int.self, forKey: .slowModeSeconds)
            let autoDeleteSeconds = try c.decodeIfPresent(Int.self, forKey: .autoDeleteSeconds)
            let archiveDoneDays = try c.decodeIfPresent(Int.self, forKey: .archiveDoneDays)
            let sharePlaces = try c.decodeIfPresent(Bool.self, forKey: .sharePlaces)
            let telegram = try c.decodeIfPresent(TelegramMeta.self, forKey: .telegram)
            let whatsapp = try c.decodeIfPresent(WhatsAppMeta.self, forKey: .whatsapp)
            let feed = try c.decodeIfPresent(FeedSettings.self, forKey: .feed)
            var extra: [String: JSONValue] = [:]
            if let dyn = try? decoder.container(keyedBy: DynamicCodingKey.self) {
                for key in dyn.allKeys where !Self.knownKeyNames.contains(key.stringValue) {
                    if let val = try? dyn.decode(JSONValue.self, forKey: key) {
                        extra[key.stringValue] = val
                    }
                }
            }
            self.init(
                description: description, icon: icon, defaultLayout: defaultLayout, onlyAdminsPost: onlyAdminsPost, onlyAdminsPin: onlyAdminsPin,
                slowModeSeconds: slowModeSeconds, autoDeleteSeconds: autoDeleteSeconds, archiveDoneDays: archiveDoneDays, sharePlaces: sharePlaces,
                telegram: telegram, whatsapp: whatsapp, feed: feed, extra: extra
            )
        }

        public func encode(to encoder: Encoder) throws {
            if !extra.isEmpty {
                var dyn = encoder.container(keyedBy: DynamicCodingKey.self)
                for (k, v) in extra where !Self.knownKeyNames.contains(k) {
                    if let key = DynamicCodingKey(stringValue: k) {
                        try dyn.encode(v, forKey: key)
                    }
                }
            }
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encodeIfPresent(description, forKey: .description)
            try c.encodeIfPresent(icon, forKey: .icon)
            try c.encodeIfPresent(defaultLayout, forKey: .defaultLayout)
            try c.encodeIfPresent(onlyAdminsPost, forKey: .onlyAdminsPost)
            try c.encodeIfPresent(onlyAdminsPin, forKey: .onlyAdminsPin)
            try c.encodeIfPresent(slowModeSeconds, forKey: .slowModeSeconds)
            try c.encodeIfPresent(autoDeleteSeconds, forKey: .autoDeleteSeconds)
            try c.encodeIfPresent(archiveDoneDays, forKey: .archiveDoneDays)
            try c.encodeIfPresent(sharePlaces, forKey: .sharePlaces)
            try c.encodeIfPresent(telegram, forKey: .telegram)
            try c.encodeIfPresent(whatsapp, forKey: .whatsapp)
            try c.encodeIfPresent(feed, forKey: .feed)
        }

        public var normalized: ChatSettings? {
            let c = ChatSettings(
                description: description, icon: icon, defaultLayout: defaultLayout, onlyAdminsPost: onlyAdminsPost, onlyAdminsPin: onlyAdminsPin,
                slowModeSeconds: slowModeSeconds, autoDeleteSeconds: autoDeleteSeconds, archiveDoneDays: archiveDoneDays, sharePlaces: sharePlaces, telegram: telegram, whatsapp: whatsapp, feed: feed, extra: extra
            )
            return c == ChatSettings() ? nil : c
        }

        /// Whether any shared-room field (not `archiveDoneDays`/`defaultLayout`) is set.
        public var hasRoomSettings: Bool {
            description != nil || onlyAdminsPost == true || onlyAdminsPin == true || (slowModeSeconds ?? 0) > 0 || (autoDeleteSeconds ?? 0) > 0
        }

        public static let defaultLayoutOptions: [(id: String, label: String)] = [
            ("list", "List"),
            ("photos", "Photos"),
            ("files", "Files"),
            ("map", "Map"),
            ("board", "Board"),
            ("calendar", "Calendar"),
            ("timeline", "Timeline"),
            ("links", "Links"),
        ]

        public static let slowModeOptions: [(seconds: Int, label: String)] = [
            (0, "Off"),
            (10, "10 seconds"),
            (30, "30 seconds"),
            (60, "1 minute"),
            (300, "5 minutes"),
            (900, "15 minutes"),
            (3600, "1 hour"),
        ]

        public static let autoDeleteOptions: [(seconds: Int, label: String)] = [
            (0, "Off"),
            (300, "5 minutes"),
            (3600, "1 hour"),
            (86_400, "24 hours"),
            (604_800, "7 days"),
            (2_592_000, "30 days"),
        ]

        public static let disappearOptions: [(seconds: Int, label: String)] = [
            (0, "Off"),
            (30, "30 seconds"),
            (300, "5 minutes"),
            (3600, "1 hour"),
            (86_400, "24 hours"),
            (604_800, "7 days"),
        ]

        public static let liveLocationOptions: [(minutes: Int, label: String)] = [
            (15, "15 minutes"),
            (60, "1 hour"),
            (480, "8 hours"),
        ]

        public static func formatDuration(_ seconds: Int) -> String {
            if seconds < 60 { return "\(seconds)s" }
            if seconds < 3600 { return "\(seconds / 60)m" }
            if seconds < 86_400 { return "\(seconds / 3600)h" }
            return "\(seconds / 86_400)d"
        }

        public static func formatCountdown(_ remainingMs: Int64) -> String {
            let totalSec = max(0, Int((remainingMs + 999) / 1000))
            if totalSec <= 0 { return "0s" }
            if totalSec < 60 { return "\(totalSec)s" }
            let mins = totalSec / 60
            if mins < 60 { return "\(mins)m" }
            let hrs = mins / 60
            if hrs < 24 { return "\(hrs)h" }
            return "\(hrs / 24)d"
        }

        public static let archiveDoneOptions: [(days: Int, label: String)] = [
            (0, "Never"),
            (1, "After a day"),
            (7, "After a week"),
            (30, "After 30 days"),
        ]

        public static func archiveDoneLabel(_ days: Int) -> String {
            archiveDoneOptions.first { $0.days == days }?.label ?? "After \(days) days"
        }
    }

    public var id: String
    public var name: String
    public var owner_id: String
    public var lock: Lock
    public var ai_access: AIAccess
    public var created_at: Int64
    /// PIN verifier: salt, hash and iterations, as the web app made them.
    public var pin: JSONValue?
    public var hidden: Bool
    public var role: Role?
    public var members: Int?
    /// Set when the vault is end-to-end encrypted. Its owner gets the key wrapped under their PIN and the recovery
    /// key; anyone else gets their own copy (`member`), or `member: null` before they ask for one.
    public var encryption: JSONValue?
    /// For the owner of an encrypted vault: how many members asked for its key and wait to be let in.
    public var waiting: Int?
    /// Set by the owner of a vault locked by their PIN: everyone in it must lock it with a PIN of their own first.
    /// `lock`, `pin` and `hidden` are this account's own, as each member's lock is theirs.
    public var members_need_pin: Bool?
    /// True while this account is a member who hasn't yet set the PIN the owner asks for, or hasn't been let in to an
    /// encrypted vault: the server sends none of its cards.
    public var withheld: Bool?
    /// Explicit per-vault override, or nil when following the owner's default AI access.
    public var ai_access_override: AIAccess? = nil
    /// This account's notification settings for this vault (mode, throttle, mute, quiet schedule).
    public var notify: VaultNotify? = nil
    /// Admin-controlled room settings (description, broadcast mode, pin restriction, slow mode).
    public var chat: ChatSettings? = nil
    /// Other member's display identity in a 2-member shared space (for sidebar/header avatars).
    public struct Peer: Codable, Sendable, Hashable {
        public var id: String
        public var name: String
        public var picture: String?
        public var anonymous: Bool?

        public init(id: String, name: String, picture: String? = nil, anonymous: Bool? = nil) {
            self.id = id
            self.name = name
            self.picture = picture
            self.anonymous = anonymous
        }
    }

    /// How a private space appears in the sidebar and headers while locked.
    public struct LockedDisplay: Codable, Sendable, Hashable {
        public enum Mode: String, Codable, Sendable, CaseIterable { case discreet, disguise, locked }
        public var mode: Mode
        public var name: String?
        public var icon: String?
        public var preview: String?

        private enum CodingKeys: String, CodingKey {
            case mode = "style"
            case name
            case icon
            case preview
        }

        private static func cleanField(_ raw: String?, max: Int) -> String? {
            guard let raw else { return nil }
            let scalars = raw.unicodeScalars.map { s -> UnicodeScalar in
                (s.value < 0x20 || s.value == 0x7F) ? " " : s
            }
            let cleaned = String(String.UnicodeScalarView(scalars))
                .components(separatedBy: .whitespacesAndNewlines)
                .filter { !$0.isEmpty }
                .joined(separator: " ")
            guard !cleaned.isEmpty else { return nil }
            var out = ""
            for ch in cleaned {
                if out.utf16.count + String(ch).utf16.count > max { break }
                out.append(ch)
            }
            let trimmed = out.trimmingCharacters(in: .whitespaces)
            return trimmed.isEmpty ? nil : trimmed
        }

        public init(mode: Mode = .discreet, name: String? = nil, icon: String? = nil, preview: String? = nil) {
            self.mode = mode
            self.name = Self.cleanField(name, max: 60)
            self.icon = Self.cleanField(icon, max: 16)
            self.preview = Self.cleanField(preview, max: 80)
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let rawStyle = try c.decodeIfPresent(String.self, forKey: .mode)
            let parsedMode = rawStyle.flatMap(Mode.init(rawValue:)) ?? .discreet
            let rawName = try c.decodeIfPresent(String.self, forKey: .name)
            let rawIcon = try c.decodeIfPresent(String.self, forKey: .icon)
            let rawPreview = try c.decodeIfPresent(String.self, forKey: .preview)
            self.init(
                mode: parsedMode,
                name: parsedMode == .disguise ? rawName : nil,
                icon: parsedMode == .disguise ? rawIcon : nil,
                preview: parsedMode == .disguise ? rawPreview : nil
            )
        }

        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(mode, forKey: .mode)
            if mode == .disguise {
                try c.encodeIfPresent(name, forKey: .name)
                try c.encodeIfPresent(icon, forKey: .icon)
                try c.encodeIfPresent(preview, forKey: .preview)
            }
        }

        public var normalized: LockedDisplay? {
            let n = LockedDisplay(mode: mode, name: mode == .disguise ? name : nil, icon: mode == .disguise ? icon : nil, preview: mode == .disguise ? preview : nil)
            return n.mode == .discreet ? nil : n
        }
    }

    public struct ResolvedLockedDisplay: Sendable, Hashable {
        public var name: String
        public var icon: String?
        public var preview: String?
        public var showLockIcon: Bool
        public var isDisguised: Bool

        public var style: LockedDisplay.Mode {
            if showLockIcon { return .locked }
            if isDisguised { return .disguise }
            return .discreet
        }
    }

    /// Epoch ms when this account pinned this vault to the top of its vault list, or nil if unpinned.
    public var pinned_at: Int64? = nil
    /// Epoch ms when this account archived this space (hides into Archived section and silences unread/push).
    public var archived_at: Int64? = nil
    /// Friendly alias if this account joined this space anonymously.
    public var my_alias: String? = nil
    /// Space-scoped pseudonymous author ID (`anon:<uuid>`) paired with `my_alias`.
    public var my_alias_id: String? = nil
    /// In a 2-member shared space, the other member's display identity (or anonymous alias).
    public var peer: Peer? = nil
    /// How this account wants this private space presented while locked.
    public var locked_display: LockedDisplay? = nil
    /// The owner's timed AI access (`read` or `write`) until `ai_access_until`; sent only to the owner.
    public var ai_temp_access: AIAccess? = nil
    /// Epoch ms when `ai_temp_access` ends (server-enforced), or nil when there's no session.
    public var ai_access_until: Int64? = nil
    /// Whether server Cloud translation is allowed for this space (default true unless encrypted).
    public var cloud_translate: Bool? = nil
    /// Whether server photo OCR & semantic search are allowed for this space (default true unless encrypted).
    public var photo_ocr: Bool? = nil

    public func resolveLockedDisplay(locked: Bool) -> ResolvedLockedDisplay {
        guard locked else {
            return ResolvedLockedDisplay(name: name, icon: chat?.icon, preview: nil, showLockIcon: false, isDisguised: false)
        }
        // Hidden spaces stay completely neutral when locked — never show a padlock or custom disguise.
        if hidden {
            return ResolvedLockedDisplay(name: "Notes", icon: nil, preview: nil, showLockIcon: false, isDisguised: false)
        }
        let d = locked_display?.normalized
        switch d?.mode ?? .discreet {
        case .disguise:
            return ResolvedLockedDisplay(
                name: d?.name?.nilIfEmpty ?? name,
                icon: d?.icon?.nilIfEmpty ?? chat?.icon,
                preview: d?.preview?.nilIfEmpty,
                showLockIcon: false,
                isDisguised: true
            )
        case .locked:
            return ResolvedLockedDisplay(name: name, icon: nil, preview: "Locked", showLockIcon: true, isDisguised: false)
        case .discreet:
            return ResolvedLockedDisplay(name: name, icon: chat?.icon, preview: nil, showLockIcon: false, isDisguised: false)
        }
    }

    public var aiAccessSetting: AIAccessSetting {
        switch ai_access_override {
        case nil: .default
        case .off: .off
        case .read: .read
        case .write: .write
        }
    }

    public var isPrivate: Bool { lock == .pin }
    /// True when the space's unlock screen should stay quiet (no padlock or "is locked" banner)
    /// so a disguised or hidden space's cover identity is not given away.
    public var usesDiscreetUnlockScreen: Bool { hidden || locked_display?.mode == .disguise }
    public var isArchived: Bool { (archived_at ?? 0) > 0 }
    public var isEncrypted: Bool { encryption.map { !$0.isNull } ?? false }
    public var privacyTier: PrivacyTier {
        if isEncrypted { return .encrypted }
        if isPrivate { return .locked }
        return .standard
    }
    public var allowsCloudTranslate: Bool { !isEncrypted && cloud_translate != false }
    public var allowsPhotoOcr: Bool { !isEncrypted && photo_ocr != false }
    /// Whether a feed's posts here may be summarized, voted on and saved. A PIN keeps a space off the screen, not from the
    /// server; only encryption does that. What shows while it's locked is up to where it's shown.
    public var allowsFeedAi: Bool { !isWithheld && allowsCloudTranslate }
    /// Whether a space with feed AI also has no PIN and isn't hidden, so what's made from it may show, and be kept, at any time.
    public var isOpenToFeedAi: Bool { allowsFeedAi && !isPrivate && pin == nil && !hidden && !needsMemberPins }
    /// The Feed Spaces with a PIN, or hidden, that are unlocked now, and other people's, whose owner may have a PIN on it that
    /// isn't told here. Encrypted ones too: the server uses none of their posts, but only names what was learned while no such
    /// space is locked.
    public static func unlockedPrivateFeeds(_ vaults: [Vault], locked: Set<String>) -> [String] {
        vaults.filter { $0.isFeedSpace && !$0.isWithheld && !locked.contains($0.id) && (!$0.isOpenToFeedAi || !$0.isOwner) }.map(\.id)
    }
    public var isOwner: Bool { (role ?? .owner) == .owner }
    public var isAdmin: Bool { let r = role ?? .owner; return r == .owner || r == .admin }
    public var canPost: Bool {
        if isAdmin { return true }
        if role == .viewer { return false }
        return chat?.onlyAdminsPost != true
    }
    public var canPin: Bool {
        guard canPost else { return false }
        if chat?.onlyAdminsPin == true { return isAdmin }
        return true
    }
    public var isWithheld: Bool { withheld ?? false }
    public var needsMemberPins: Bool { members_need_pin ?? false }
    /// This account's copy of the key is a member's, not the owner's.
    public var isMemberCopy: Bool { encryption?.objectValue?.keys.contains("member") ?? false }
    /// Every account's diary is a vault like any other, made at its first sign-in.
    public func isDiary(of userId: String) -> Bool { id == "diary-\(userId)" }
    public func isDefault(of userId: String) -> Bool { id == "vault-\(userId)" }
    /// Every account's Quick notes: a space made for it at sign-in (or by the app, for an account from before it), where
    /// what's written outside any space goes, as the web's `quickNotesId`.
    public static func quickNotesId(of userId: String) -> String { "notes-\(userId)" }
    public func isQuickNotes(of userId: String) -> Bool { id == Self.quickNotesId(of: userId) }
    /// Every account's Reports space, made for it at sign-in.
    public static func reportsId(of userId: String) -> String { "reports-\(userId)" }
    public func isReports(of userId: String) -> Bool { id == Self.reportsId(of: userId) }
    /// One of the four built-in spaces (Personal, Quick notes, Diary, Reports), which can never be deleted.
    public var isBuiltIn: Bool {
        isDefault(of: owner_id) || isQuickNotes(of: owner_id) || isDiary(of: owner_id) || isReports(of: owner_id)
    }
    /// Whether this space holds the account's Telegram Saved Messages (one-sided feed, not a two-sided chat).
    public var isSavedMessages: Bool {
        guard let t = chat?.telegram else { return false }
        return t.saved == true || t.me == "user\(t.chat)"
    }
    public var isChatSpace: Bool {
        (members ?? 1) > 1 || chat?.telegram != nil || chat?.whatsapp != nil
    }
    /// True when this space is a dedicated Feed Space (has `chat.feed` and is not a Telegram/WhatsApp chat).
    public var isFeedSpace: Bool {
        chat?.feed != nil && chat?.telegram == nil && chat?.whatsapp == nil
    }
    /// True for a 1-on-1 chat, where sender names are omitted on entries, pins, and chat-list previews.
    /// `others` (how many other people have written here) is only worked out when the other rules leave it open.
    public func isOneOnOne(others: @autoclosure () -> Int) -> Bool {
        guard isChatSpace && !isSavedMessages else { return false }
        if let personal = chat?.telegram?.personal { return personal }
        if let personal = chat?.whatsapp?.personal { return personal }
        return (members ?? 1) <= 2 && others() <= 1
    }
}

public struct Account: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var email: String
    public var name: String
    /// The Google profile photo's address, when there is one.
    public var picture: String?
}

public struct SessionInfo: Codable, Sendable {
    public var user: Account
    public var vaults: [Vault]
    /// Only on a native sign-in: the session, sent back as a bearer token.
    public var token: String?
    /// Resolved developer + user feature flags for the signed-in account.
    public var features: UserFeaturesState?
}

/// A card shared with this account from outside its vaults.
public struct SharedCard: Codable, Sendable, Hashable {
    public enum Role: String, Codable, Sendable { case view, comment, edit }
    public var card_id: String
    public var role: Role
    public var shared_by: String
}

/// A card shared with everyone in one of this account's vaults. It shows in that vault as well as its own.
public struct VaultShare: Codable, Sendable, Hashable {
    public var card_id: String
    public var vault_id: String
}

/// How many comments on a card are still open.
public struct CommentCount: Codable, Sendable, Hashable {
    public var card_id: String
    public var open: Int
}

/// A user-defined tab grouping specific vaults / chat rooms.
public struct ChatFolder: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var vaultIds: [String]

    public init(id: String, name: String, vaultIds: [String]) {
        self.id = id
        self.name = name
        self.vaultIds = vaultIds
    }

    /// The id of the folder Telegram's chats go into, as the web's `TELEGRAM_FOLDER`.
    public static let telegramId = "telegram"
    /// As many folders as are kept, and spaces in one, as the web's `MAX_FOLDERS` and `MAX_FOLDER_SPACES`.
    public static let maxFolders = 20
    public static let maxFolderSpaces = 200

    /// Adds `vaultIds` to the `"telegram"` folder (matched by id even if renamed), creating it last if absent and within limits, as the web's `withTelegramFolder`.
    public static func withTelegramFolder(_ folders: [ChatFolder], adding vaultIds: [String]) -> [ChatFolder] {
        guard !vaultIds.isEmpty else { return folders }
        var out = folders
        let idx: Int
        if let had = out.firstIndex(where: { $0.id == telegramId }) {
            idx = had
        } else {
            guard out.count < maxFolders else { return folders }
            out.append(ChatFolder(id: telegramId, name: "Telegram", vaultIds: []))
            idx = out.count - 1
        }
        var ids = out[idx].vaultIds
        for id in vaultIds where !ids.contains(id) && ids.count < maxFolderSpaces { ids.append(id) }
        guard !ids.isEmpty else { return folders }
        out[idx].vaultIds = ids
        return out
    }
}

/// A tab above the list of spaces: All, Feeds, Shared, Personal, or one of the account's own folders, as the web's
/// `folderScope.ts`. The one picked narrows the list, and the views across spaces (Today, the calendar, Photos).
public struct FolderTab: Sendable, Hashable, Identifiable {
    public let id: String
    public let label: String

    public static let all = "all"
    public static let feeds = "feeds"
    public static let shared = "shared"
    public static let personal = "personal"
    public static let reservedIds: Set<String> = [all, feeds, shared, personal]

    /// The tabs there are: Feeds when any Feed Space exists; Shared and Personal when some space is shared.
    public static func tabs(_ shown: [Vault], _ folders: [ChatFolder]) -> [FolderTab] {
        let hasFeeds = shown.contains { $0.isFeedSpace }
        let hasShared = shown.contains { ($0.members ?? 1) > 1 }
        return [FolderTab(id: all, label: "All")]
            + (hasFeeds ? [FolderTab(id: feeds, label: "Feeds")] : [])
            + (hasShared ? [FolderTab(id: shared, label: "Shared"), FolderTab(id: personal, label: "Personal")] : [])
            + folders.filter { !reservedIds.contains($0.id) }.map { FolderTab(id: $0.id, label: $0.name) }
    }

    /// The spaces in a folder, in the order given.
    public static func spaces(in id: String, _ shown: [Vault], _ folders: [ChatFolder]) -> [Vault] {
        switch id {
        case feeds: return shown.filter { $0.isFeedSpace }
        case shared: return shown.filter { ($0.members ?? 1) > 1 }
        case personal: return shown.filter { ($0.members ?? 1) <= 1 && !$0.isFeedSpace }
        case all: return shown
        default:
            guard let folder = folders.first(where: { $0.id == id }) else { return shown }
            let ids = Set(folder.vaultIds)
            return shown.filter { ids.contains($0.id) }
        }
    }
}

/// What `/shared` answers. Servers from before vault shares, comment counts, and chat folders leave them out.
public struct SharedResponse: Codable, Sendable {
    public var cards: [SharedCard]
    public var vaults: [VaultShare]?
    public var comments: [CommentCount]?
    public var folders: [ChatFolder]?
    public var notify_default: NotifyMode?

    public init(cards: [SharedCard], vaults: [VaultShare]? = nil, comments: [CommentCount]? = nil, folders: [ChatFolder]? = nil, notify_default: NotifyMode? = nil) {
        self.cards = cards
        self.vaults = vaults
        self.comments = comments
        self.folders = folders
        self.notify_default = notify_default
    }
}

public struct PullResponse: Codable, Sendable {
    public var records: [CardRecord]
    /// Cards that moved out of this account's reach, to remove from the device.
    public var gone: [String]?
    public var next: Int64
    public var more: Bool

    public init(records: [CardRecord], gone: [String]? = nil, next: Int64, more: Bool) {
        self.records = records
        self.gone = gone
        self.next = next
        self.more = more
    }
}

public enum PushResult: Sendable {
    case ok(id: String, seq: Int64)
    /// Both sides changed; this device's newer version was saved, replacing `loser`.
    case clientWon(id: String, seq: Int64, loser: CardRecord)
    /// Both sides changed; the server's newer version was kept.
    case serverWon(id: String, server: CardRecord)
    case retry(id: String)
    /// Forbidden or too large: the server won't take it as it is. Includes `server` when the account can still read it.
    case refused(id: String, server: CardRecord? = nil)

    public var id: String {
        switch self {
        case .ok(let id, _), .clientWon(let id, _, _), .serverWon(let id, _), .retry(let id), .refused(let id, _): id
        }
    }
}

extension PushResult: Decodable {
    private enum Keys: String, CodingKey { case id, status, seq, loser, server }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let id = try c.decode(String.self, forKey: .id)
        switch try c.decode(String.self, forKey: .status) {
        case "ok": self = .ok(id: id, seq: try c.decode(Int64.self, forKey: .seq))
        case "conflict_client_won":
            self = .clientWon(id: id, seq: try c.decode(Int64.self, forKey: .seq), loser: try c.decode(CardRecord.self, forKey: .loser))
        case "conflict_server_won": self = .serverWon(id: id, server: try c.decode(CardRecord.self, forKey: .server))
        case "retry": self = .retry(id: id)
        case "forbidden": self = .refused(id: id, server: try c.decodeIfPresent(CardRecord.self, forKey: .server))
        default: self = .refused(id: id, server: nil)
        }
    }
}

public enum Limits {
    public static let pushBatch = 40
}

/// Done todos due to move to the Archive on their own, by their spaces' `archiveDoneDays` setting, as the web's `autoArchive.ts`.
public enum AutoArchive {
    public static let dayMs: Int64 = 86_400_000

    /// Done todos left unchanged for at least their space's `archiveDoneDays` days, counted from the last change
    /// (`max(updatedAt, completedAt ?? 0)`). Only in spaces this account can change and not locked on this device.
    public static func doneTodosToArchive(todos: [Card], vaults: [Vault], locked: Set<String>, now: Int64) -> [Card] {
        var after: [String: Int64] = [:]
        for v in vaults {
            if let days = v.chat?.archiveDoneDays, days > 0, !locked.contains(v.id), !v.isWithheld, v.canPost {
                after[v.id] = Int64(days) * dayMs
            }
        }
        guard !after.isEmpty else { return [] }
        return todos.filter { t in
            guard let wait = after[t.vaultId] else { return false }
            return t.type == .todo && t.isDone && !t.archived && !t.viewOnly && now - max(t.updatedAt, t.completedAt ?? 0) >= wait
        }
    }
}
