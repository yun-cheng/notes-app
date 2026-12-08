#if os(macOS)
import Sparkle
import SwiftUI

/// Updates from inside the Mac app, as it isn't in the App Store: Sparkle looks for a newer release on GitHub about once
/// a day and shows its own window to install it, which puts the new app in place and opens it again. It takes only a
/// release signed with the update key (`scripts/mac-update-key.sh`). The release workflow gives the address and the
/// key's public half; a build without them, as from Xcode, has no updates.
@MainActor
final class Updates: NSObject, ObservableObject {
    static let shared: Updates? = {
        let info = { (key: String) in Bundle.main.object(forInfoDictionaryKey: key) as? String ?? "" }
        return info("SUFeedURL").isEmpty || info("SUPublicEDKey").isEmpty ? nil : Updates()
    }()

    private let controller = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: nil, userDriverDelegate: nil)
    /// Not while it's already looking or installing.
    @Published private(set) var canCheck = false
    private var started = false

    func start() {
        guard !started else { return }
        started = true
        controller.updater.publisher(for: \.canCheckForUpdates).assign(to: &$canCheck)
        controller.startUpdater()
    }

    func check() { controller.checkForUpdates(nil) }
}

struct CheckForUpdatesButton: View {
    @ObservedObject var updates: Updates

    var body: some View {
        Button("Check for Updates…") { updates.check() }.disabled(!updates.canCheck)
    }
}
#endif
