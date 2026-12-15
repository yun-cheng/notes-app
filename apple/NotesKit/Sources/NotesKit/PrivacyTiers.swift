import Foundation

/// Three-tier privacy model with explicit trade-offs shown when choosing or upgrading a space's privacy level.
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
        case .standard: "Normal space. Always open, all features on."
        case .locked: "Keeps people using your device out. Keeps cloud features, with optional timed AI."
        case .encrypted: "Zero-knowledge. Even the server admin cannot read your notes."
        }
    }

    public var keeps: [String] {
        switch self {
        case .standard:
            [
                "Cloud translation (Gemma 4) & photo search/OCR",
                "AI / MCP access (follows your account default)",
                "Link previews, rich notifications & full-history search",
            ]
        case .locked:
            [
                "PIN / biometric lock & auto-lock on unfocus",
                "Discreet or disguised sidebar appearance",
                "Cloud translation (Gemma 4) & photo search/OCR (toggleable)",
                "AI / MCP off by default, with 5/15/30 min temporary sessions",
            ]
        case .encrypted:
            [
                "End-to-end encryption — server sees only ciphertext",
                "PIN / biometric lock, recovery key & discreet/disguised look",
                "On-device translation & local search while unlocked",
            ]
        }
    }

    public var loses: [String] {
        switch self {
        case .standard:
            []
        case .locked:
            [
                "Visible only after unlocking on this device (redacted notifications while locked)",
                "Not included in default quick-capture or bulk exports",
            ]
        case .encrypted:
            [
                "AI / MCP access (permanent and temporary) — server cannot read notes",
                "Cloud translation (falls back to on-device only)",
                "Photo search, OCR & semantic photo search",
                "Server link previews & rich notification previews",
                "Password reset without your recovery key",
            ]
        }
    }
}

public enum PrivacyTiers {
    public static let hiddenSpaceLoses: [String] = [
        "Hidden from the sidebar and spaces list until unlocked via \"Open a hidden space\"",
        "No unread badges, notifications, or quick-switch access while locked",
        "Must be unlocked separately by PIN every time you want to check it",
    ]

    public static let aiSessionDurations: [Int] = [5, 15, 30]

    public static func formatCountdown(_ remainingMs: Int64) -> String {
        let totalSec = max(0, Int((remainingMs + 999) / 1000))
        let mins = totalSec / 60
        let secs = totalSec % 60
        return String(format: "%d:%02d", mins, secs)
    }
}

public struct ActiveAiSession: Sendable, Equatable {
    public var access: Vault.AIAccess
    public var until: Int64
    public var remainingMs: Int64

    public init(access: Vault.AIAccess, until: Int64, remainingMs: Int64) {
        self.access = access
        self.until = until
        self.remainingMs = remainingMs
    }
}
