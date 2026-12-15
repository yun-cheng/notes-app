import Foundation

/// A space's privacy level and what it keeps and loses, worded as on the web (`src/domain/privacyTiers.ts`).
public enum PrivacyTier: String, CaseIterable, Sendable, Identifiable {
    case standard
    case locked
    case encrypted

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .standard: "Standard"
        case .locked: "Screen-Locked (PIN)"
        case .encrypted: "End-to-End Encrypted"
        }
    }

    public var tagline: String {
        switch self {
        case .standard: "Always open while signed in. Full cloud & device features."
        case .locked: "Keeps family or shared-device users out without giving up cloud features."
        case .encrypted: "Zero-knowledge: even the server admin cannot read notes, comments, photos, or files."
        }
    }

    public var keeps: [String] {
        switch self {
        case .standard:
            [
                "Global Search, Today, Calendar, Photos, Map, and rich notifications",
                "Cloud translation, Photo search & OCR, voice transcripts, link previews",
                "MCP / AI access (permanent or timed) and instant sharing",
            ]
        case .locked:
            [
                "PIN / biometric unlock, discreet or disguised sidebar, lock on unfocus",
                "MCP / AI access (off by default; supports 5–30 min timed sessions)",
                "Cloud translation, Photo search & OCR, voice transcripts, link previews",
                "Easy PIN reset (no recovery key needed) and instant sharing",
            ]
        case .encrypted:
            [
                "On-device encryption for notes, comments, photos, files, places, and faces",
                "On-device Search, Calendar, Photos, Faces, Map, and on-device translation when unlocked",
                "Discreet or disguised sidebar, lock on unfocus, and encrypted sharing",
            ]
        }
    }

    public var loses: [String] {
        switch self {
        case .standard:
            []
        case .locked:
            [
                "Hidden from global Search, Today, Calendar, Photos, and Map while locked",
                "Notification previews are redacted while locked",
                "Server can still read notes (trusts server admin)",
            ]
        case .encrypted:
            [
                "No cloud MCP / AI access, Cloud translation, or server Photo OCR",
                "No voice transcripts, link previews, or single-card sharing",
                "No server-assisted PIN reset — losing both PIN and recovery key permanently loses data",
                PrivacyTiers.encryptedSharedLoss,
            ]
        }
    }
}

public enum PrivacyTiers {
    /// The encrypted tier's loss that only matters once someone else is in the space.
    public static let encryptedSharedLoss = "Shared members must set a PIN and be manually \"Let in\" by the owner"

    public static let hiddenSpaceLoses: [String] = [
        "Removed from the sidebar and Spaces list until opened via Settings → Open a hidden space",
        "No notifications, unread badges, or Quick Capture targeting while locked",
        "Exits back to home immediately when locked",
    ]

    public static let aiSessionDurations: [Int] = [5, 15, 30]

    /// What an active session can be extended by.
    public static let aiSessionExtensions: [Int] = [5, 15]

    /// How long after `until` a session still shows as ending, with Revoke, in case this device's clock runs fast.
    public static let aiSessionGraceMs: Int64 = 5 * 60_000

    public static func formatCountdown(_ remainingMs: Int64) -> String {
        let totalSec = max(0, Int((remainingMs + 999) / 1000))
        let mins = totalSec / 60
        let secs = totalSec % 60
        return String(format: "%d:%02d", mins, secs)
    }

    /// How long until a countdown for sessions ending at `untils` next changes at `nowMs`: the next whole second while
    /// any is active, then once when the last ending one is gone, and nil when nothing is left to wait for.
    public static func nextTick(untils: [Int64], nowMs: Int64) -> Int64? {
        let active = untils.filter { $0 > nowMs }
        if !active.isEmpty { return active.map { ($0 - nowMs - 1) % 1000 + 1 }.min() }
        return untils.map { $0 + aiSessionGraceMs - nowMs }.filter { $0 > 0 }.min()
    }

    /// Every time from `nowMs` at which a countdown for sessions ending at `untils` changes (`nextTick`), `nowMs` first.
    public static func ticks(untils: [Int64], from nowMs: Int64) -> [Int64] {
        var out = [nowMs]
        var t = nowMs
        while let wait = nextTick(untils: untils, nowMs: t) {
            t += wait
            out.append(t)
        }
        return out
    }
}

/// A timed AI session as its owner sees it: active (counting down) until `until`, then ending for a grace period.
public struct AiSession: Sendable, Equatable {
    public var access: Vault.AIAccess
    public var until: Int64
    public var ending: Bool
    public var remainingMs: Int64

    public init(access: Vault.AIAccess, until: Int64, ending: Bool, remainingMs: Int64) {
        self.access = access
        self.until = until
        self.ending = ending
        self.remainingMs = remainingMs
    }

    /// How its time reads: the countdown while active, "Ending…" once its time is up.
    public var timeWords: String { ending ? "Ending…" : "\(PrivacyTiers.formatCountdown(remainingMs)) left" }
}

extension Vault {
    /// This owner's timed AI session on a non-encrypted space at `nowMs`: active before `until`, ending for
    /// `PrivacyTiers.aiSessionGraceMs` after it, and nil (gone) otherwise.
    public func aiSession(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> AiSession? {
        guard isOwner, !isEncrypted, let access = ai_temp_access, access != .off, let until = ai_access_until,
              nowMs < until + PrivacyTiers.aiSessionGraceMs else { return nil }
        return AiSession(access: access, until: until, ending: nowMs >= until, remainingMs: max(0, until - nowMs))
    }

    /// Whether a timed AI session would add access: an owned, non-encrypted space whose own AI access is below write.
    public var canOpenTempAi: Bool { isOwner && !isEncrypted && ai_access != .write }

    /// The temporary access levels that add to this space's own: only write when it already allows read.
    public var tempAiChoices: [AIAccess] { ai_access == .read ? [.write] : [.read, .write] }
}
