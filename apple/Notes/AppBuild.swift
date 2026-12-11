import Foundation
import NotesKit

/// Which build this is. A build from Xcode (the Debug configuration) is its own app, "Notes Dev" on an amber icon, with
/// its own bundle ID (`dev.notesapp.notes.dev`), data, sign-in and link scheme (`notesapp-dev`), so it's installed beside
/// the released app rather than over it. project.yml sets these, and Info.plist carries the scheme as `AppScheme`.
enum AppBuild {
    static let id = Bundle.main.bundleIdentifier ?? "dev.notesapp.notes"
    static let scheme = Bundle.main.object(forInfoDictionaryKey: "AppScheme") as? String ?? "notesapp"
    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    static var isDev: Bool { scheme == "notesapp-dev" }

    /// The server the app uses: the real one, or `-server http://localhost:5191` at launch for another.
    static let site = UserDefaults.standard.string(forKey: "server").flatMap(URL.init(string:)) ?? ServerAPI.production

    /// Another server's name in what's kept on this device ("localhost-5191"), nil for the real one. Accounts, sign-ins,
    /// databases, drafts and files are kept apart for each: a server that doesn't know an account signs it out, which
    /// deletes what's kept of it here.
    static let otherServer: String? = site == ServerAPI.production ? nil : [site.host(), site.port.map(String.init)].compactMap { $0 }.joined(separator: "-")

    /// A name something is kept under, for the server in use.
    static func kept(_ name: String) -> String { otherServer.map { "\(name)@\($0)" } ?? name }

    /// Where the server's databases and files are kept.
    static let folder: URL = {
        let notes = URL.applicationSupportDirectory.appending(path: "Notes", directoryHint: .isDirectory)
        let f = otherServer.map { notes.appending(path: "servers/\($0)", directoryHint: .isDirectory) } ?? notes
        try? FileManager.default.createDirectory(at: f, withIntermediateDirectories: true)
        return f
    }()

    /// Telegram live sync API credentials supplied at build time via `TELEGRAM_API_ID` / `TELEGRAM_API_HASH`.
    static var telegramKeys: (id: Int32, hash: String)? {
        let rawObj = Bundle.main.object(forInfoDictionaryKey: "TelegramApiId")
        let id: Int32? = {
            if let s = rawObj as? String { return Int32(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
            if let n = rawObj as? NSNumber { return n.int32Value }
            return nil
        }()
        let hash = (Bundle.main.object(forInfoDictionaryKey: "TelegramApiHash") as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let id, id > 0, !hash.isEmpty else { return nil }
        return (id, hash)
    }
}
