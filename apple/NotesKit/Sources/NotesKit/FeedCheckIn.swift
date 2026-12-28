import Foundation

/// Something learned about what someone reads, strong enough to offer as a setting of their own.
public struct FeedTasteSuggestion: Identifiable, Sendable, Equatable {
    public enum Bucket: String, Sendable { case authorWeights, kindWeights, labelWeights, sourceWeights }

    public let bucket: Bucket
    public let key: String
    public let display: String
    public let learned: Double
    public let reason: String

    public var id: String { "\(bucket.rawValue):\(key)" }
    public var isBoost: Bool { learned > 0 }
    public var weight: Double { isBoost ? 2 : -2 }
}

/// A PTT board that isn't followed yet, which someone might like.
public struct FeedBoardDiscovery: Codable, Sendable, Equatable {
    public struct Sample: Codable, Sendable, Equatable {
        public let title: String
        public let url: String?
        public let pushLabel: String?
    }

    public let board: String
    public let label: String
    public let reason: String
    public let samplePosts: [Sample]
}

/// What For You offers above its posts, as the web's `computeTasteCheckInSuggestions` and its suggested board.
public enum FeedCheckIn {
    private static let threshold = 0.75
    private static let cooldownMs: Int64 = 7 * 86_400_000

    /// Said of a suggested board while a private feed is locked: the server's reason may name a topic read there.
    public static let reasonWithoutTopics = "Posts similar to what you read"

    /// Up to 4, the strongest first. `allow` says which may be named, and is asked before the strongest are picked.
    public static func suggestions(
        _ profile: FeedTasteProfile, labels: [String: String], nowMs: Int64, allow: (FeedTasteSuggestion) -> Bool = { _ in true }
    ) -> [FeedTasteSuggestion] {
        if profile.checkinDismissedAt > 0, nowMs - profile.checkinDismissedAt < cooldownMs { return [] }
        var out: [FeedTasteSuggestion] = []

        func collect(_ bucket: FeedTasteSuggestion.Bucket, _ learned: [String: Double], _ set: [String: Double], _ name: (String) -> String?) {
            for (key, value) in learned where !key.isEmpty && abs(value) >= threshold && (set[key] ?? 0) == 0 {
                guard let display = name(key) else { continue }
                out.append(FeedTasteSuggestion(
                    bucket: bucket, key: key, display: display, learned: value,
                    reason: value > 0 ? "You've consistently engaged with \(display)" : "You've been dialing down \(display)"
                ))
            }
        }
        collect(.labelWeights, profile.learnedLabels, profile.labelWeights) { "#\(labels[$0] ?? $0)" }
        collect(.authorWeights, profile.learnedAuthors, profile.authorWeights) {
            $0.hasPrefix("@") || $0.contains(where: \.isWhitespace) ? $0 : "@\($0)"
        }
        collect(.kindWeights, profile.learnedKinds, profile.kindWeights) { FeedDigest.kindLabel($0) }
        for (key, stat) in profile.sourceStats ?? [:] where !key.isEmpty && (profile.sourceWeights?[key] ?? 0) == 0 {
            let (a, b) = FeedRanking.decayed(stat, nowMs: nowMs)
            let mean = a / (a + b)
            guard a + b >= 7, mean >= 0.72 || mean <= 0.28 else { continue }
            let display = FeedDigest.formatSourceKeyLabel(key)
            out.append(FeedTasteSuggestion(
                bucket: .sourceWeights, key: key, display: display, learned: floor((mean - 0.5) * 400 + 0.5) / 100,
                reason: mean >= 0.72 ? "You frequently read \(display)" : "You usually skip \(display)"
            ))
        }
        let ranked = out.filter(allow).sorted { x, y in
            if abs(x.learned) != abs(y.learned) { return abs(x.learned) > abs(y.learned) }
            return (x.bucket.rawValue, x.key) < (y.bucket.rawValue, y.key)
        }
        return Array(ranked.prefix(4))
    }

    /// What saving `suggestions` changes, keeping what's set already.
    public static func patch(_ profile: FeedTasteProfile, _ suggestions: [FeedTasteSuggestion], done: Bool) -> FeedTasteProfilePatch {
        func with(_ bucket: FeedTasteSuggestion.Bucket, _ set: [String: Double]) -> [String: Double]? {
            let new = suggestions.filter { $0.bucket == bucket }
            return new.isEmpty ? nil : new.reduce(into: set) { $0[$1.key] = $1.weight }
        }
        var patch = FeedTasteProfilePatch()
        patch.labelWeights = with(.labelWeights, profile.labelWeights)
        patch.authorWeights = with(.authorWeights, profile.authorWeights)
        patch.kindWeights = with(.kindWeights, profile.kindWeights)
        patch.sourceWeights = with(.sourceWeights, profile.sourceWeights ?? [:])
        patch.dismissCheckIn = done ? true : nil
        return patch
    }

    /// The space a suggested PTT board is followed in: this one if it has PTT, else one named PTT, else the first with a
    /// PTT post. Never one that's locked, which a message about it would name.
    public static func followIn(_ vaults: [Vault], current: String?, locked: Set<String>, withPtt: [String]) -> Vault? {
        let open = vaults.filter { !$0.isEncrypted && !$0.isWithheld && !locked.contains($0.id) && $0.isAdmin }
        let named = open.filter { $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().contains(#/^ptt\b/#) }
        return open.first { vault in vault.id == current && (withPtt.contains(vault.id) || named.contains { $0.id == vault.id }) }
            ?? named.first
            ?? withPtt.lazy.compactMap { id in open.first { $0.id == id } }.first
    }
}
