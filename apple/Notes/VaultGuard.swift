import Foundation
import NotesKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Suppresses window-resign auto-lock while an in-app OS biometric prompt (Touch ID / Face ID) is active.
enum VaultResignGuard {
    @MainActor static var suppressionCount = 0

    static func suppressing<T>(_ body: () async throws -> T) async rethrows -> T {
        await MainActor.run { suppressionCount += 1 }
        do {
            let result = try await body()
            await MainActor.run { suppressionCount = max(0, suppressionCount - 1) }
            return result
        } catch {
            await MainActor.run { suppressionCount = max(0, suppressionCount - 1) }
            throw error
        }
    }
}

enum FocusLockDecision: Equatable {
    case none
    case lockAll
    case lockExcept(String?)
}

/// Decides what to lock across a page/tab/window focus transition when "Lock after: Leaving the space" is active.
func spaceFocusLockDecision(oldPage: Page?, nextPage: Page?, lockOnSpaceLeave: Bool) -> FocusLockDecision {
    guard lockOnSpaceLeave else { return .none }
    let oldVault = oldPage?.spaceVaultId
    let nextVault = nextPage?.spaceVaultId
    if let oldVault, nextVault != oldVault { return .lockExcept(nextVault) }
    if let nextVault { return .lockExcept(nextVault) }
    if nextPage?.isStagingForHiddenUnlock != true { return .lockAll }
    return .none
}

/// Keeping private vaults shut, as the web's `VaultLocks`: every open vault locks after five minutes with no click,
/// tap or key, and when the app goes to the background (`NotesApp`); after five wrong PINs, the next try waits 30
/// seconds. Before 2026-11-25 the apps locked only when asked to.
enum VaultGuard {
    /// Configured idle lock duration (1, 5 or 15 min), nil when set to "Leaving the app"; `-vaultIdleSeconds 10` overrides.
    @MainActor
    static var idle: Duration? {
        let set = UserDefaults.standard.double(forKey: "vaultIdleSeconds")
        if set > 0 { return .seconds(set) }
        return DisplayPrefs.shared.lockIdleSeconds.map { .seconds($0) }
    }
    static let freeTries = 5
    static let wait: TimeInterval = 30
}

/// What trying a PIN came to, with the web's words for it.
enum PinResult: Equatable {
    case ok, wrong, throttled, cancelled

    var problem: String? {
        switch self {
        case .ok, .cancelled: nil
        case .wrong: "That PIN isn't right."
        case .throttled: "Too many tries. Wait 30 seconds and try again."
        }
    }
}

extension AppModel {
    /// Starts the idle lock timer again, as anything done in the app does (no timer when set to Leaving the app).
    func touchVaults() {
        idleLock?.cancel()
        guard !openVaults.isEmpty, let idle = VaultGuard.idle else { return idleLock = nil }
        idleLock = Task { [weak self] in
            try? await Task.sleep(for: idle)
            guard !Task.isCancelled else { return }
            self?.lockAll()
        }
    }

    private var pinThrottled: Bool { Date() < pinBlockedUntil }

    /// A wrong PIN: the fifth in a row makes the next try wait.
    private func pinFailed() -> PinResult {
        pinFailures += 1
        if pinFailures >= VaultGuard.freeTries {
            pinBlockedUntil = Date().addingTimeInterval(VaultGuard.wait)
            pinFailures = 0
        }
        return .wrong
    }

    /// Opens a private vault with its PIN, unless too many wrong ones were just tried.
    func unlock(_ vault: Vault, pin: String) async -> PinResult {
        guard !pinThrottled else { return .throttled }
        let epoch = lockEpoch
        if await unlock(vault, pin: pin, recoveryKey: false) { return .ok }
        return lockEpoch == epoch ? pinFailed() : .cancelled
    }

    /// Opens every hidden vault this PIN opens, as one try, as the web's.
    func unlockHidden(pin: String) async -> PinResult {
        guard !pinThrottled else { return .throttled }
        let epoch = lockEpoch
        var opened = 0
        for vault in vaults where vault.hidden && !openVaults.contains(vault.id) {
            guard lockEpoch == epoch else { return .cancelled }
            if await unlock(vault, pin: pin, recoveryKey: false) { opened += 1 }
        }
        if opened > 0 { return .ok }
        return lockEpoch == epoch ? pinFailed() : .cancelled
    }
}

#if os(macOS)
/// Every click and key in the app counts as being there. And as the web's lock when its page is hidden: a Mac's
/// scene doesn't go to the background when its window is minimized or the app hidden, so those lock here, as does the
/// screen sleeping or locking.
@MainActor
enum VaultActivity {
    private static var monitor: Any?
    private static var hidden: [NSObjectProtocol] = []

    static func watch(_ model: AppModel) {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown]) { [weak model] event in
            model?.touchVaults()
            return event
        }
        let lock: @Sendable (Notification) -> Void = { [weak model] _ in Task { @MainActor in model?.lockAll() } }
        let lockIfAllMinimized: @Sendable (Notification) -> Void = { [weak model] note in
            let closing = note.name == NSWindow.willCloseNotification ? (note.object as? NSWindow) : nil
            Task { @MainActor in
                let anyVisibleMain = NSApp.windows.contains { $0 !== closing && $0.isVisible && !$0.isMiniaturized && $0.canBecomeMain }
                if !anyVisibleMain {
                    model?.lockAll()
                }
            }
        }
        let center = NotificationCenter.default
        let workspace = NSWorkspace.shared.notificationCenter
        hidden = [
            center.addObserver(forName: NSWindow.didMiniaturizeNotification, object: nil, queue: .main, using: lockIfAllMinimized),
            center.addObserver(forName: NSWindow.willCloseNotification, object: nil, queue: .main, using: lockIfAllMinimized),
            center.addObserver(forName: NSApplication.didHideNotification, object: nil, queue: .main, using: lock),
            center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak model] _ in
                MainActor.assumeIsolated {
                    guard DisplayPrefs.shared.lockOnSpaceLeave,
                          VaultResignGuard.suppressionCount == 0,
                          NSApp.modalWindow == nil,
                          !NSApp.windows.contains(where: { $0 is NSSavePanel }) else { return }
                    model?.lockAll()
                }
            },
            workspace.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main, using: lock),
            workspace.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main, using: lock),
            workspace.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main, using: lock),
            DistributedNotificationCenter.default().addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main, using: lock),
        ]
    }
}
#else
/// Every touch in the app counts as being there: a recognizer on the window that sees each touch begin and never takes it.
final class TouchWatcher: UIGestureRecognizer, UIGestureRecognizerDelegate {
    private let touched: () -> Void

    init(_ touched: @escaping () -> Void) {
        self.touched = touched
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
        delegate = self
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        touched()
        state = .failed
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}

@MainActor
enum VaultActivity {
    private static let watchedWindows = NSHashTable<UIWindow>.weakObjects()

    static func watch(_ model: AppModel) {
        let windows = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
        for window in windows where !watchedWindows.contains(window) {
            watchedWindows.add(window)
            window.addGestureRecognizer(TouchWatcher { [weak model] in Task { @MainActor in model?.touchVaults() } })
        }
    }
}
#endif
