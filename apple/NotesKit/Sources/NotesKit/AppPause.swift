import Foundation
import Observation

/// Whether the owner has paused this version of the app for a fault in it, as the web's `src/state/appPaused.ts`. Each
/// request says which version this is and each answer says whether it's paused, so it's as fresh as the last one. The
/// server decides, and turns this version's changes away: they wait here until the app is updated.
@MainActor @Observable
public final class AppPause {
    public static let shared = AppPause()

    nonisolated static let header = "X-App-Version"
    nonisolated static let paused = "X-App-Paused"
    /// "mac 2026.12.29.6".
    nonisolated static let app: String = {
        #if os(macOS)
        let platform = "mac"
        #else
        let platform = "ios"
        #endif
        return "\(platform) \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")"
    }()

    /// What to tell the person, or nil when this version isn't paused.
    public private(set) var words: String?

    func heard(_ header: String?) {
        let next = header.map(Self.say)
        if next != words { words = next }
    }

    private static func say(_ header: String) -> String {
        let why = header == "1" ? "" : header.removingPercentEncoding ?? ""
        return "This version of Notes is paused because of a problem\(why.isEmpty ? "." : ": \(why)") What you write is safe on this device and syncs once you update."
    }
}
