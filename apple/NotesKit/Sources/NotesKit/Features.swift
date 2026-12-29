import Foundation

/// Resolved developer + user feature flags for an account, mirroring `src/domain/features.ts`
/// and Android's `UserFeaturesState`.
public struct UserFeaturesState: Codable, Sendable, Equatable {
    public var resolved: [String: Bool]
    public var serverAllowed: [String: Bool]
    public var serverFlags: [String: String]
    public var overrides: [String: Bool]
    public var goals: [String]

    public init(
        resolved: [String: Bool] = FeatureFlags.defaultResolved(),
        serverAllowed: [String: Bool] = FeatureFlags.defaultResolved(),
        serverFlags: [String: String] = FeatureFlags.defaultServerFlags(),
        overrides: [String: Bool] = [:],
        goals: [String] = []
    ) {
        self.resolved = resolved
        self.serverAllowed = serverAllowed
        self.serverFlags = serverFlags
        self.overrides = overrides
        self.goals = goals
    }

    private enum CodingKeys: String, CodingKey {
        case resolved, serverAllowed, serverFlags, overrides, goals
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.resolved = try c.decodeIfPresent([String: Bool].self, forKey: .resolved) ?? FeatureFlags.defaultResolved()
        self.serverAllowed = try c.decodeIfPresent([String: Bool].self, forKey: .serverAllowed) ?? FeatureFlags.defaultResolved()
        self.serverFlags = try c.decodeIfPresent([String: String].self, forKey: .serverFlags) ?? FeatureFlags.defaultServerFlags()
        self.overrides = try c.decodeIfPresent([String: Bool].self, forKey: .overrides) ?? [:]
        self.goals = try c.decodeIfPresent([String].self, forKey: .goals) ?? []
    }

    public func isEnabled(_ key: String) -> Bool {
        if key == FeatureFlags.meetings && resolved[FeatureFlags.calls] == false {
            return false
        }
        return resolved[key] ?? true
    }

    public func isServerAllowed(_ key: String) -> Bool {
        if key == FeatureFlags.meetings && serverAllowed[FeatureFlags.calls] == false {
            return false
        }
        return serverAllowed[key] ?? true
    }
}

public struct FeatureMeta: Sendable, Identifiable, Equatable {
    public var id: String { key }
    public let key: String
    public let title: String
    public let description: String
    public let userToggleable: Bool

    public init(key: String, title: String, description: String, userToggleable: Bool) {
        self.key = key
        self.title = title
        self.description = description
        self.userToggleable = userToggleable
    }
}

public struct UsageGoal: Sendable, Identifiable, Equatable {
    public let id: String
    public let label: String
    public let hint: String
    public let enables: [String]

    public init(id: String, label: String, hint: String, enables: [String]) {
        self.id = id
        self.label = label
        self.hint = hint
        self.enables = enables
    }
}

/// Shared feature flags & user feature toggles for Apple platforms, mirroring `src/domain/features.ts`.
///
/// - 5 user-toggleable specialized features: boards, planning, meetings, templates, private_spaces.
/// - 5 developer-only kill switches: calls, ai_mcp, photo_ai, telegram_sync, integrations.
/// - Core everyday primitives (Journal, Notes/Todos, Photos, Links, Files, Map, Stickers, and
///   simple Voice/Video calls) stay always on for users.
/// - Turning a feature off only hides UI entry points — never deletes data.
public enum FeatureFlags {
    public static let boards = "boards"
    public static let planning = "planning"
    public static let meetings = "meetings"
    public static let templates = "templates"
    public static let privateSpaces = "private_spaces"

    public static let calls = "calls"
    public static let aiMcp = "ai_mcp"
    public static let photoAi = "photo_ai"
    public static let telegramSync = "telegram_sync"
    public static let integrations = "integrations"

    public static let userKeys: [String] = [boards, planning, meetings, templates, privateSpaces]
    public static let devKeys: [String] = [calls, aiMcp, photoAi, telegramSync, integrations]
    public static let allKeys: [String] = userKeys + devKeys
    public static let userKeySet: Set<String> = Set(userKeys)

    public static let meta: [FeatureMeta] = [
        FeatureMeta(
            key: boards,
            title: "Project Boards",
            description: "Kanban board layout and tag-group columns for organizing work.",
            userToggleable: true
        ),
        FeatureMeta(
            key: planning,
            title: "Timeline & Planning",
            description: "Calendar and Timeline views in navigation and space layouts.",
            userToggleable: true
        ),
        FeatureMeta(
            key: meetings,
            title: "Meeting Tools",
            description: "Drop-in voice rooms, external guest links, screen sharing, captions, and host moderation. Simple voice & video calls always stay on.",
            userToggleable: true
        ),
        FeatureMeta(
            key: templates,
            title: "Templates",
            description: "Reusable note and checklist templates.",
            userToggleable: true
        ),
        FeatureMeta(
            key: privateSpaces,
            title: "Private & Encrypted Spaces",
            description: "PIN locks, end-to-end encryption recovery keys, and hidden spaces.",
            userToggleable: true
        ),
        FeatureMeta(
            key: calls,
            title: "Voice & Video Calls (global)",
            description: "Developer kill switch for all voice and video calling.",
            userToggleable: false
        ),
        FeatureMeta(
            key: aiMcp,
            title: "AI & MCP Connector (global)",
            description: "Developer kill switch for MCP / AI app settings.",
            userToggleable: false
        ),
        FeatureMeta(
            key: photoAi,
            title: "AI Photo Search (global)",
            description: "Developer kill switch for AI photo scanning and semantic search.",
            userToggleable: false
        ),
        FeatureMeta(
            key: telegramSync,
            title: "Telegram Live Sync (global)",
            description: "Off stops every app writing to Telegram, within minutes: new messages, edits, reactions and deletes.",
            userToggleable: false
        ),
        FeatureMeta(
            key: integrations,
            title: "External Integrations (global)",
            description: "Developer kill switch for Notion, Google Photos, and Calendar sync.",
            userToggleable: false
        ),
    ]

    public static let usageGoals: [UsageGoal] = [
        UsageGoal(
            id: "simple",
            label: "Simple notes & chat",
            hint: "Keep it calm — hides boards, timeline, meeting tools, templates, and locks",
            enables: []
        ),
        UsageGoal(
            id: "projects",
            label: "Projects & planning",
            hint: "Project Boards, Calendar & Timeline",
            enables: [boards, planning]
        ),
        UsageGoal(
            id: "meetings",
            label: "Team meetings",
            hint: "Screen sharing, guest call links, voice rooms & moderation",
            enables: [meetings]
        ),
        UsageGoal(
            id: "templates",
            label: "Reusable templates",
            hint: "Checklists and repeat note templates",
            enables: [templates]
        ),
        UsageGoal(
            id: "private",
            label: "Private & locked spaces",
            hint: "PIN locks, end-to-end encryption & hidden spaces",
            enables: [privateSpaces]
        ),
    ]

    public static func defaultResolved() -> [String: Bool] {
        Dictionary(uniqueKeysWithValues: allKeys.map { ($0, true) })
    }

    public static func defaultServerFlags() -> [String: String] {
        Dictionary(uniqueKeysWithValues: allKeys.map { ($0, "on") })
    }

    public static func defaultState() -> UserFeaturesState {
        UserFeaturesState()
    }

    /// Derives active usage goals directly from effective feature booleans (mirrors Web `activeGoalsFromResolved`).
    public static func activeGoalsFromResolved(_ resolved: [String: Bool]) -> [String] {
        var active: [String] = []
        for goal in usageGoals where goal.id != "simple" {
            if !goal.enables.isEmpty && goal.enables.allSatisfy({ resolved[$0] != false }) {
                active.append(goal.id)
            }
        }
        if active.isEmpty && userKeys.allSatisfy({ resolved[$0] == false }) {
            return ["simple"]
        }
        return active
    }

    /// Computes user overrides for all 5 user-toggleable keys from selected usage goals.
    public static func overridesFromGoals(_ goals: [String]) -> [String: Bool] {
        var enabled = Set<String>()
        for id in goals {
            if let goal = usageGoals.first(where: { $0.id == id }) {
                for key in goal.enables {
                    enabled.insert(key)
                }
            }
        }
        return Dictionary(uniqueKeysWithValues: userKeys.map { ($0, enabled.contains($0)) })
    }

    /// Applies an optimistic local update respecting `serverAllowed` before the server responds.
    public static func applyOptimistic(
        current: UserFeaturesState,
        overridesPatch: [String: Bool]? = nil,
        goalsPatch: [String]? = nil
    ) -> UserFeaturesState {
        var nextOverrides = current.overrides
        if let patch = overridesPatch {
            for (k, v) in patch where userKeySet.contains(k) {
                nextOverrides[k] = v
            }
        }
        var nextResolved = current.resolved
        for k in userKeys {
            let allowed = current.isServerAllowed(k)
            nextResolved[k] = allowed && (nextOverrides[k] ?? true)
        }
        if nextResolved[calls] == false {
            nextResolved[meetings] = false
        }
        return UserFeaturesState(
            resolved: nextResolved,
            serverAllowed: current.serverAllowed,
            serverFlags: current.serverFlags,
            overrides: nextOverrides,
            goals: goalsPatch ?? current.goals
        )
    }
}

public extension ServerAPI {
    /// Fetches resolved developer + user feature flags for the signed-in account.
    func features() async throws -> UserFeaturesState {
        try await json(UserFeaturesState.self, "/me/features")
    }

    /// Saves the signed-in user's specialized feature toggles and usage goals.
    func updateFeatures(overrides: [String: Bool]? = nil, goals: [String]? = nil) async throws -> UserFeaturesState {
        struct Body: Encodable, Sendable {
            let overrides: [String: Bool]?
            let goals: [String]?
        }
        return try await json(UserFeaturesState.self, "/me/features", method: "PUT", body: Body(overrides: overrides, goals: goals))
    }
}
