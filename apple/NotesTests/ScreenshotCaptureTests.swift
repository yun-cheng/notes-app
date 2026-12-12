import Foundation
@testable import Notes
@testable import NotesKit
import SwiftUI
import XCTest

#if os(iOS)
import UIKit
#else
import AppKit
#endif

private enum CaptureMode: Equatable {
    case main
    case signIn
    case macSearchOverlay
}

@MainActor
@Observable
private final class CaptureHostState {
    var mode: CaptureMode = .main
    var colorScheme: ColorScheme = .light
}

#if os(macOS)
/// Prevents AppKit from shrinking the 1440x900 desktop capture window to fit
/// headless CI runners' smaller virtual display (1024x768).
private final class CaptureWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        frameRect
    }
}
#endif

/// Cross-platform screenshot capture suite for iPhone, iPad, and macOS.
///
/// Guarded by the `NOTES_SCREENSHOTS_DIR` environment variable (forwarded by `xcodebuild test`
/// via `TEST_RUNNER_NOTES_SCREENSHOTS_DIR=...`) so regular `NotesTests` CI runs skip it cleanly.
///
/// When `NOTES_DEMO_SERVER_URL` (e.g. `http://127.0.0.1:5191`) is provided, connects to the exact
/// same seeded `npm run demo` server used by Web and Android so every platform renders identical
/// spaces, cards, photos, files, and locked Diary. Otherwise falls back to `FakeNotesHttpServer`.
@MainActor
final class ScreenshotCaptureTests: XCTestCase {
    private struct CaptureRootView: View {
        let model: AppModel
        let window: WindowState
        let host: CaptureHostState

        #if os(macOS)
        @ViewBuilder
        private var macMainContent: some View {
            // Render the real Sidebar + detail layout directly so macOS 26's NavigationSplitView
            // Liquid Glass (`NSGlassEffectView`) doesn't paint a solid white mask during cacheDisplay.
            HStack(spacing: 0) {
                Sidebar()
                    .scrollContentBackground(.hidden)
                    .background(Theme.surface)
                    .frame(width: 248)
                Divider()
                VStack(spacing: 0) {
                    MacTabBar()
                    NavigationStack {
                        PageView(page: window.page)
                            .id(window.activeTabId)
                    }
                    .sessionBanner()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .id(model.accountId)
            .overlay { if let id = window.openEntry { EntryOverlay(id: id) } }
            .overlay { if let request = window.viewer { MediaViewer(request: request) { window.viewer = nil } } }
            .overlay(alignment: .bottom) { ToastView() }
            .tint(Theme.accent)
        }
        #endif

        var body: some View {
            ZStack {
                switch host.mode {
                case .signIn:
                    SignInView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Theme.bg)
                case .main:
                    #if os(macOS)
                    macMainContent
                    #else
                    MainView()
                    #endif
                case .macSearchOverlay:
                    #if os(macOS)
                    macMainContent
                    #else
                    MainView()
                    #endif
                        .overlay {
                            ZStack {
                                Color.black.opacity(0.32)
                                    .ignoresSafeArea()
                                CommandPalette()
                                    .frame(width: 580, height: 520)
                                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                                            .stroke(Theme.line, lineWidth: 1)
                                    )
                                    .shadow(color: Color.black.opacity(0.25), radius: 28, y: 12)
                            }
                        }
                }
            }
            .environment(model)
            .environment(window)
            .preferredColorScheme(host.colorScheme)
        }
    }

    private var fakeServer: FakeNotesHttpServer?
    private var model: AppModel?
    private var signedInAccountId: String?
    private var previousTheme: String = DisplayPrefs.shared.theme

    override func tearDown() async throws {
        DisplayPrefs.shared.theme = previousTheme
        if let model {
            if let fakeServer {
                await NotesTestEnv.tearDown(model: model, server: fakeServer)
            } else {
                model.setLiveActive(false)
                model.lockAll()
                await model.sync?.settled()
                model.forgetAccount()
                if let acctId = signedInAccountId {
                    model.people.forget(accountId: acctId)
                    model.telegram.forget(accountId: acctId)
                    Keychain.clear(for: acctId)
                    NotesTestEnv.wipeAccountFiles(accountIds: [acctId])
                }
                Attachments.shared.forgetTempFiles()
            }
        }
        fakeServer = nil
        model = nil
        signedInAccountId = nil
    }

    func testCaptureAllAppleScreensLightAndDark() async throws {
        let env = ProcessInfo.processInfo.environment
        let outPath = (env["NOTES_SCREENSHOTS_DIR"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        try XCTSkipIf(outPath.isEmpty, "Skipping Apple screenshot capture unless NOTES_SCREENSHOTS_DIR is set")

        let outRoot = URL(fileURLWithPath: outPath, isDirectory: true)
        try FileManager.default.createDirectory(at: outRoot, withIntermediateDirectories: true)

        let variantPrefix = (env["NOTES_SCREENSHOT_VARIANT"] ?? defaultVariantPrefix())
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let demoURLString = (env["NOTES_DEMO_SERVER_URL"] ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let liveDemo = !demoURLString.isEmpty

        previousTheme = DisplayPrefs.shared.theme

        let prepared = try await prepareModel(demoURLString: demoURLString)
        let m = prepared.model
        self.model = m
        self.fakeServer = prepared.fakeServer
        self.signedInAccountId = prepared.accountId

        let windowState = WindowState(
            initialPage: .journal(StreamFilter(vaultId: prepared.personalVaultId)),
            persistsTabs: false
        )
        windowState.sidebarHidden = false
        windowState.attach(to: m)
        defer { windowState.detach() }

        let hostState = CaptureHostState()
        let hostView = CaptureRootView(model: m, window: windowState, host: hostState)

        let screenCapture = try mountHost(view: hostView)
        defer { screenCapture.tearDown() }

        let photoSettleMs: UInt64 = liveDemo ? 1_600 : 500
        let mapSettleMs: UInt64 = 2_200

        let steps: [(id: String, settleMs: UInt64, navigate: @MainActor () -> Void)] = [
            ("journal", photoSettleMs, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .journal(StreamFilter(vaultId: prepared.personalVaultId))
            }),
            ("board", 700, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .journal(StreamFilter(vaultId: prepared.personalVaultId, board: "state"))
            }),
            ("calendar", 700, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .calendar()
            }),
            ("timeline", 700, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .timeline()
            }),
            ("photos", liveDemo ? 2_000 : 600, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .photos()
            }),
            ("links", 700, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .links()
            }),
            ("files", 700, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .files()
            }),
            ("map", mapSettleMs, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .map()
            }),
            ("spaces", 600, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .vaults
            }),
            ("tags", 600, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .tags
            }),
            ("search", 700, {
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .journal(StreamFilter(vaultId: prepared.personalVaultId))
                #if os(macOS)
                windowState.showPalette = false
                hostState.mode = .macSearchOverlay
                #else
                hostState.mode = .main
                windowState.showPalette = true
                #endif
            }),
            ("trash", 600, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .trash()
            }),
            ("history", 700, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .history()
            }),
            ("settings", 600, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .settings
            }),
            ("locked-space", 600, {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                windowState.page = .journal(StreamFilter(vaultId: prepared.lockedVaultId))
            }),
            ("entry-sheet", liveDemo ? 1_400 : 700, {
                hostState.mode = .main
                windowState.showPalette = false
                m.addingAccount = false
                windowState.page = .journal(StreamFilter(vaultId: prepared.personalVaultId))
                windowState.openEntry = prepared.sampleNoteId
            }),
            ("sign-in", 600, {
                windowState.showPalette = false
                windowState.openEntry = nil
                m.addingAccount = false
                hostState.mode = .signIn
            }),
        ]

        var totalWritten = 0
        for theme in ["light", "dark"] {
            print("[AppleShots] Switching theme=\(theme) variant=\(variantPrefix)")
            fflush(stdout)
            DisplayPrefs.shared.theme = theme
            hostState.colorScheme = (theme == "dark") ? .dark : .light
            screenCapture.applyTheme(theme)
            await pumpRunLoop(milliseconds: 400)

            let variantDir = outRoot.appendingPathComponent("\(variantPrefix)-\(theme)", isDirectory: true)
            try FileManager.default.createDirectory(at: variantDir, withIntermediateDirectories: true)

            for step in steps {
                print("[AppleShots] Capturing \(variantPrefix)-\(theme)/\(step.id)")
                fflush(stdout)
                m.toast = nil
                step.navigate()
                await pumpRunLoop(milliseconds: step.settleMs)
                m.toast = nil
                await pumpRunLoop(milliseconds: 150)

                let png = try screenCapture.capturePNG()
                XCTAssertGreaterThan(png.count, 512, "Expected non-empty PNG for \(variantPrefix)-\(theme)/\(step.id)")
                let dest = variantDir.appendingPathComponent("\(step.id).png")
                try png.write(to: dest, options: .atomic)
                totalWritten += 1
            }

            // Reset modal state between Light and Dark passes cleanly.
            windowState.showPalette = false
            windowState.openEntry = nil
            hostState.mode = .main
            await pumpRunLoop(milliseconds: 300)

            let journalBytes = try Data(contentsOf: variantDir.appendingPathComponent("journal.png"))
            let settingsBytes = try Data(contentsOf: variantDir.appendingPathComponent("settings.png"))
            XCTAssertNotEqual(
                journalBytes,
                settingsBytes,
                "Expected distinct screenshots for \(variantPrefix)-\(theme)/journal.png vs settings.png"
            )
        }

        XCTAssertEqual(totalWritten, steps.count * 2, "Expected all Light + Dark Apple screenshots")
    }

    // MARK: - Model preparation

    private struct PreparedModel {
        let model: AppModel
        let fakeServer: FakeNotesHttpServer?
        let accountId: String
        let personalVaultId: String
        let lockedVaultId: String
        let sampleNoteId: String
    }

    private func prepareModel(demoURLString: String) async throws -> PreparedModel {
        if !demoURLString.isEmpty {
            let demoURL = try XCTUnwrap(URL(string: demoURLString), "Invalid NOTES_DEMO_SERVER_URL: \(demoURLString)")
            let (info, token) = try await ServerAPI(site: demoURL, token: nil).demoSession(sam: false)
            NotesTestEnv.wipeAccountFiles(accountIds: [info.user.id])

            let m = AppModel(site: demoURL)
            try await NotesTestEnv.waitUntil(timeoutSeconds: 15) { m.phase != .loading }
            m.setLiveActive(false)
            await m.signedIn(info, token: token)
            m.setLiveActive(false)
            try await NotesTestEnv.waitUntil(timeoutSeconds: 90) {
                m.phase == .signedIn &&
                    m.accountId == info.user.id &&
                    m.loaded &&
                    m.sync != nil &&
                    m.sync?.state == .idle &&
                    !m.cards.isEmpty
            }
            await m.refresh()
            m.toast = nil

            let personal = try XCTUnwrap(
                m.vaults.first(where: { $0.name == "Personal" && $0.lock != .pin }) ??
                    m.vaults.first(where: { $0.lock != .pin }),
                "Could not find unlocked Personal vault"
            )
            let locked = try XCTUnwrap(
                m.vaults.first(where: { $0.name == "Diary" && $0.lock == .pin }) ??
                    m.vaults.first(where: { $0.lock == .pin }),
                "Could not find PIN-locked Diary vault"
            )
            let sample = try XCTUnwrap(
                m.cards.first(where: { $0.id == "demo-note-launch" && !$0.deleted }) ??
                    m.cards.first(where: { $0.vaultId == personal.id && !$0.deleted && !$0.title.isEmpty }),
                "Could not find canonical demo note"
            )

            return PreparedModel(
                model: m,
                fakeServer: nil,
                accountId: info.user.id,
                personalVaultId: personal.id,
                lockedVaultId: locked.id,
                sampleNoteId: sample.id
            )
        }

        // Offline fallback when running without the live demo server.
        let srv = try FakeNotesHttpServer()
        let acctId = srv.snapshot().account.id
        let lockedId = "v-diary-locked"
        let lockedVault = FakeNotesHttpServer.makeVault(
            id: lockedId,
            name: "Diary",
            ownerId: acctId,
            lock: .pin,
            pin: VaultPin.hash("2468")
        )
        srv.withState { st in
            st.vaults.append(lockedVault)
            st.seq = 1
            st.records["locked-entry-1"] = CardRecord(
                id: "locked-entry-1",
                vault_id: lockedId,
                updated_at: 2_500,
                deleted: false,
                seq: 1,
                payload: #"{"type":"note","title":"Private reflection","tags":[],"content":{"type":"doc"}}"#
            )
        }
        let m = try await NotesTestEnv.startSignedIn(server: srv, liveActive: false)
        let personalId = "vault-\(acctId)"
        _ = await m.save(
            [Entry(kind: .note, title: "Welcome to Notes", content: Doc.fromText("Offline fallback fixture."), tags: ["work"])],
            SaveOptions(vaultId: personalId)
        )
        await m.refresh()
        m.toast = nil
        let sampleId = try XCTUnwrap(m.cards.first(where: { $0.title == "Welcome to Notes" })?.id)
        return PreparedModel(
            model: m,
            fakeServer: srv,
            accountId: acctId,
            personalVaultId: personalId,
            lockedVaultId: lockedId,
            sampleNoteId: sampleId
        )
    }

    private func defaultVariantPrefix() -> String {
        #if os(macOS)
        return "macos-desktop"
        #else
        return UIDevice.current.userInterfaceIdiom == .pad ? "ipados-ipad" : "ios-iphone"
        #endif
    }

    private func pumpRunLoop(milliseconds: UInt64) async {
        let slices: UInt64 = 5
        let perSlice = max(milliseconds / slices, 20)
        for _ in 0..<slices {
            await Task.yield()
            try? await Task.sleep(for: .milliseconds(Int(perSlice)))
        }
    }

    // MARK: - Platform screenshot host

    private struct ScreenCaptureHandle {
        let applyTheme: @MainActor (String) -> Void
        let capturePNG: @MainActor () throws -> Data
        let tearDown: @MainActor () -> Void
    }

    private func mountHost<V: View>(view: V) throws -> ScreenCaptureHandle {
        #if os(iOS)
        guard let scene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first
        else {
            throw NSError(domain: "ScreenshotCaptureTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "No active UIWindowScene"])
        }

        let hostWindow = UIWindow(windowScene: scene)
        hostWindow.frame = scene.coordinateSpace.bounds
        hostWindow.windowLevel = .normal + 10
        let controller = UIHostingController(rootView: view)
        hostWindow.rootViewController = controller
        hostWindow.makeKeyAndVisible()

        return ScreenCaptureHandle(
            applyTheme: { theme in
                hostWindow.overrideUserInterfaceStyle = (theme == "dark") ? .dark : .light
            },
            capturePNG: {
                hostWindow.layoutIfNeeded()
                let bounds = hostWindow.bounds
                let format = UIGraphicsImageRendererFormat()
                format.scale = max(hostWindow.traitCollection.displayScale, 2.0)
                format.opaque = true
                let renderer = UIGraphicsImageRenderer(bounds: bounds, format: format)
                let image = renderer.image { _ in
                    // Draw hostWindow (which includes any presented UIKit sheets such as EntrySheet & CommandPalette).
                    hostWindow.drawHierarchy(in: bounds, afterScreenUpdates: true)
                }
                guard let data = image.pngData() else {
                    throw NSError(domain: "ScreenshotCaptureTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode UIImage as PNG"])
                }
                return data
            },
            tearDown: {
                hostWindow.isHidden = true
                hostWindow.rootViewController = nil
            }
        )
        #else
        let rect = NSRect(x: 0, y: 0, width: 1440, height: 900)
        let nsWindow = CaptureWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        // ARC owns `nsWindow`; without this, AppKit releases it again on `close()` and crashes in tearDown.
        nsWindow.isReleasedWhenClosed = false
        nsWindow.title = "Notes"
        nsWindow.toolbarStyle = .unified
        nsWindow.toolbar = NSToolbar(identifier: "NotesCaptureToolbar")
        let controller = NSHostingController(rootView: view)
        controller.view.frame = rect
        nsWindow.contentViewController = controller
        nsWindow.setContentSize(rect.size)
        nsWindow.makeKeyAndOrderFront(nil)

        return ScreenCaptureHandle(
            applyTheme: { theme in
                let appearance = NSAppearance(named: theme == "dark" ? .darkAqua : .aqua)
                nsWindow.appearance = appearance
                NSApp?.appearance = appearance
            },
            capturePNG: {
                guard let contentView = nsWindow.contentView else {
                    throw NSError(domain: "ScreenshotCaptureTests", code: 3, userInfo: [NSLocalizedDescriptionKey: "Missing NSWindow contentView"])
                }
                let targetView = contentView.superview ?? contentView
                targetView.layoutSubtreeIfNeeded()
                let bounds = targetView.bounds
                guard let rep = targetView.bitmapImageRepForCachingDisplay(in: bounds) else {
                    throw NSError(domain: "ScreenshotCaptureTests", code: 4, userInfo: [NSLocalizedDescriptionKey: "Failed to allocate NSBitmapImageRep"])
                }
                targetView.cacheDisplay(in: bounds, to: rep)
                guard let data = rep.representation(using: .png, properties: [:]) else {
                    throw NSError(domain: "ScreenshotCaptureTests", code: 5, userInfo: [NSLocalizedDescriptionKey: "Failed to encode NSBitmapImageRep as PNG"])
                }
                return data
            },
            tearDown: {
                nsWindow.orderOut(nil)
                nsWindow.contentViewController = nil
                nsWindow.close()
            }
        )
        #endif
    }
}
