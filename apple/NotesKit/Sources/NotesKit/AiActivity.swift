import Foundation

public enum AiCardAction: String, Codable, Sendable, Hashable {
    case created, edited, trashed, restored

    public var label: String {
        switch self {
        case .created: "Created"
        case .edited: "Edited"
        case .trashed: "Trashed"
        case .restored: "Restored"
        }
    }
}

/// Snapshot carried on the newest unencrypted AI version of a card so the AI Activity feed can offer inline Undo.
public struct AiCardUndoData: Codable, Sendable, Hashable {
    public var started_at: Int64
    public var after_payload: String
    public var after_deleted: Bool
    public var before: RecentVersion.Before?

    public init(started_at: Int64, after_payload: String, after_deleted: Bool, before: RecentVersion.Before? = nil) {
        self.started_at = started_at
        self.after_payload = after_payload
        self.after_deleted = after_deleted
        self.before = before
    }
}

public struct AiCardActivityItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var at: Int64
    public var via: String
    public var action: AiCardAction
    public var card_id: String
    public var version_id: Int64
    public var vault_id: String
    public var vault_name: String?
    public var title: String?
    public var card_type: String?
    public var deleted: Bool
    public var locked: Bool
    public var undo: AiCardUndoData?

    public init(
        id: String,
        at: Int64,
        via: String,
        action: AiCardAction,
        card_id: String,
        version_id: Int64,
        vault_id: String,
        vault_name: String? = nil,
        title: String? = nil,
        card_type: String? = nil,
        deleted: Bool = false,
        locked: Bool = false,
        undo: AiCardUndoData? = nil
    ) {
        self.id = id
        self.at = at
        self.via = via
        self.action = action
        self.card_id = card_id
        self.version_id = version_id
        self.vault_id = vault_id
        self.vault_name = vault_name
        self.title = title
        self.card_type = card_type
        self.deleted = deleted
        self.locked = locked
        self.undo = undo
    }

    /// Converts an undoable AI card activity item into a `RecentVersion` compatible with `Repository.syncedChange`.
    public func toRecentVersion() -> RecentVersion? {
        guard !locked, let undo else { return nil }
        return RecentVersion(
            id: version_id,
            card_id: card_id,
            vault_id: vault_id,
            started_at: undo.started_at,
            saved_at: at,
            author: nil,
            via: via,
            payload: undo.after_payload,
            deleted: undo.after_deleted,
            before: undo.before,
            mine: true,
            device: nil
        )
    }
}

public struct AiSettingActivityItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var at: Int64
    public var via: String
    public var change: SettingsChange
    public var is_latest: Bool?

    public init(id: String, at: Int64, via: String, change: SettingsChange, is_latest: Bool? = nil) {
        self.id = id
        self.at = at
        self.via = via
        self.change = change
        self.is_latest = is_latest
    }
}

/// Discriminated union of card edits and settings changes from `GET /api/ai/activity`.
public enum AiActivityItem: Codable, Sendable, Hashable, Identifiable {
    case card(AiCardActivityItem)
    case setting(AiSettingActivityItem)

    public var id: String {
        switch self {
        case .card(let c): c.id
        case .setting(let s): s.id
        }
    }

    public var at: Int64 {
        switch self {
        case .card(let c): c.at
        case .setting(let s): s.at
        }
    }

    public var via: String {
        switch self {
        case .card(let c): c.via
        case .setting(let s): s.via
        }
    }

    private enum CodingKeys: String, CodingKey { case kind }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "card":
            self = .card(try AiCardActivityItem(from: decoder))
        case "setting":
            self = .setting(try AiSettingActivityItem(from: decoder))
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: container, debugDescription: "Unknown AI activity kind: \(kind)")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .card(let item):
            try container.encode("card", forKey: .kind)
            try item.encode(to: encoder)
        case .setting(let item):
            try container.encode("setting", forKey: .kind)
            try item.encode(to: encoder)
        }
    }
}

public struct AiActivityResponse: Codable, Sendable, Equatable {
    public var items: [AiActivityItem]
    /// Count of edits & settings changes made per AI app name in the last 7 days.
    public var counts_7d: [String: Int]

    public init(items: [AiActivityItem] = [], counts_7d: [String: Int] = [:]) {
        self.items = items
        self.counts_7d = counts_7d
    }
}

public extension ServerAPI {
    /// Recent card edits and settings changes made by AI apps. Pass `limit: 0` for 7-day counts only.
    func aiActivity(app: String? = nil, limit: Int? = nil) async throws -> AiActivityResponse {
        var parts: [String] = []
        if let app, !app.isEmpty { parts.append("app=\(Self.part(app))") }
        if let limit { parts.append("limit=\(limit)") }
        let qs = parts.isEmpty ? "" : "?\(parts.joined(separator: "&"))"
        return try await json(AiActivityResponse.self, "/ai/activity\(qs)")
    }
}
