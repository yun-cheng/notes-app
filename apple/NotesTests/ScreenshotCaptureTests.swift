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
    case commandPaletteOverlay
    case searchResultsOverlay(String)
    case contextMenuOverlay(cardId: String)
    case contextMenuMoreOverlay
    case spaceMenuOverlay(vaultId: String, includeCalls: Bool)
    case multiSelectOverlay([String])
    case editorFormattingOverlay(cardId: String)
    case reactionsOverlay
    case entryPanelOverlay(EntryPanel)
    case datePickerOverlay(vaultId: String)
    case photoEditorOverlay(photoId: String, cardId: String)
    case stickerMakerOverlay
    case settingsHistory
    case stickerPickerOverlay(vaultId: String)
    case composerAddOverlay
    case newSpaceOverlay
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
        private static let macSidebarWidth: CGFloat = 248
        private static let macSidebarSpan: CGFloat = macSidebarWidth + 1
        #endif

        @ViewBuilder
        private var mainContent: some View {
            #if os(macOS)
            // Render the real Sidebar + detail layout directly so macOS 26's NavigationSplitView
            // Liquid Glass (`NSGlassEffectView`) doesn't paint a solid white mask during cacheDisplay.
            HStack(spacing: 0) {
                Sidebar()
                    .scrollContentBackground(.hidden)
                    .background(Theme.surface)
                    .frame(width: Self.macSidebarWidth)
                Divider()
                NavigationStack {
                    PageView(page: window.page, tabId: window.activeTabId)
                }
                .sessionBanner()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .id(model.accountId)
            .overlay {
                if let id = window.openEntry {
                    if model.card(id)?.feed != nil {
                        FeedPostDetailView(
                            cardId: id,
                            scrollToComments: window.openEntryScrollToComments,
                            onClose: { window.openEntry = nil },
                            onSelectTopic: { topic in window.pendingFeedTopic = topic }
                        )
                        .id(id)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Theme.bg)
                    } else {
                        EntryOverlay(id: id).id(id)
                    }
                }
            }
            .overlay {
                if let request = window.viewer {
                    MediaViewer(request: request) { window.viewer = nil }
                        .id(request.id)
                        .ignoresSafeArea()
                        .preferredColorScheme(.dark)
                }
            }
            .overlay(alignment: .bottom) { ToastView() }
            .tint(Theme.accent)
            #else
            MainView()
            #endif
        }

        private func modalCardOverlay<Content: View>(
            scrim: Double = 0.26,
            cornerRadius: CGFloat = 16,
            alignment: Alignment = .center,
            cardPadding: EdgeInsets = EdgeInsets(top: 16, leading: 16, bottom: 16, trailing: 16),
            @ViewBuilder content: () -> Content
        ) -> some View {
            let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            return mainContent
                .overlay(alignment: alignment) {
                    ZStack(alignment: alignment) {
                        Color.black.opacity(scrim)
                            .ignoresSafeArea()
                        content()
                            .background(Theme.surface, in: shape)
                            .clipShape(shape)
                            .overlay(shape.stroke(Theme.line, lineWidth: 1))
                            .shadow(color: Color.black.opacity(0.24), radius: 24, y: 10)
                            .padding(cardPadding)
                    }
                }
        }

        private static let contextMenuMoreItems: [FilterPickItem] = [
            FilterPickItem(id: "retype", label: "Make it a todo", icon: "checkmark.square", headingId: "org", headingTitle: "Organize", checked: false) {},
            FilterPickItem(id: "spaces", label: "Spaces…", icon: "tray.2", headingId: "org", headingTitle: "Organize", checked: false) {},
            FilterPickItem(id: "location", label: "Add location…", icon: "mappin.and.ellipse", headingId: "org", headingTitle: "Organize", checked: false) {},
            FilterPickItem(id: "translate", label: "Translate", icon: "translate", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
            FilterPickItem(id: "share", label: "Share…", icon: "square.and.arrow.up", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
            FilterPickItem(id: "copy-link", label: "Copy link", icon: "link", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
            FilterPickItem(id: "template", label: "Save as template", icon: "doc.on.doc", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
            FilterPickItem(id: "view-only", label: "View only", icon: "eye", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
        ]

        private static let composerAddItems: [FilterPickItem] = [
            FilterPickItem(id: "todo", label: "Todo", icon: "checkmark.circle", checked: false) {},
            FilterPickItem(id: "photo", label: "Photo or video", icon: "photo", checked: false) {},
            FilterPickItem(id: "file", label: "Attach a file", icon: "paperclip", checked: false) {},
            FilterPickItem(id: "location", label: "Current location", icon: "mappin.and.ellipse", checked: false) {},
            FilterPickItem(id: "map", label: "Choose on map", icon: "map", checked: false) {},
            FilterPickItem(id: "live-location", label: "Share live location", icon: "location.fill", checked: false) {},
            FilterPickItem(id: "view-once", label: "View once", icon: "1.circle", checked: false) {},
            FilterPickItem(id: "disappear", label: "Disappearing timer", icon: "hourglass", checked: false) {},
            FilterPickItem(id: "translate", label: "Translate on send", icon: "translate", checked: false) {},
        ]

        var body: some View {
            ZStack {
                switch host.mode {
                case .signIn:
                    #if os(macOS)
                    NavigationStack {
                        SignInView()
                            .navigationTitle("Notes")
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Theme.bg)
                    #else
                    SignInView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Theme.bg)
                    #endif
                case .main:
                    mainContent
                case .macSearchOverlay:
                    modalCardOverlay(scrim: 0.24, cornerRadius: 14) {
                        CommandPalette()
                            .frame(width: 560, height: 420)
                    }
                case .commandPaletteOverlay:
                    modalCardOverlay(scrim: 0.24, cornerRadius: 14) {
                        CommandPalette(initialQuery: "/")
                            .id("command-palette")
                            .frame(width: 560, height: 460)
                    }
                case .searchResultsOverlay(let query):
                    #if os(macOS)
                    modalCardOverlay(scrim: 0.24, cornerRadius: 14) {
                        CommandPalette(initialQuery: query)
                            .id(query)
                            .frame(width: 560, height: 460)
                    }
                    #else
                    CommandPalette(initialQuery: query)
                        .id(query)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Theme.bg)
                    #endif
                case .contextMenuOverlay(let cardId):
                    #if os(macOS)
                    let menuScrim: Double = 0
                    #else
                    let menuScrim: Double = 0.26
                    #endif
                    modalCardOverlay(scrim: menuScrim, cornerRadius: 14) {
                        if let card = model.card(cardId) {
                            List {
                                EntryMenu(card: card, picked: false, onPick: {})
                                    #if os(iOS)
                                    .listRowBackground(Theme.surface)
                                    .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
                                    #endif
                            }
                            .buttonStyle(.plain)
                            #if os(iOS)
                            // Grouped list avoids UIKit's sticky lighter-gray plain section header band behind "Color" in Dark mode,
                            // while tight row insets and compact height keep Move to Trash visible without dead trailing void.
                            .listStyle(.grouped)
                            .listSectionSpacing(6)
                            .contentMargins(.vertical, 0, for: .scrollContent)
                            .environment(\.defaultMinListRowHeight, 34)
                            .frame(maxWidth: 300, maxHeight: 500)
                            #else
                            .listStyle(.plain)
                            .environment(\.defaultMinListRowHeight, 26)
                            .frame(width: 260, height: 400)
                            #endif
                            .scrollContentBackground(.hidden)
                        }
                    }
                case .contextMenuMoreOverlay:
                    #if os(macOS)
                    let moreScrim: Double = 0
                    #else
                    let moreScrim: Double = 0.26
                    #endif
                    modalCardOverlay(scrim: moreScrim, cornerRadius: 14) {
                        VStack(spacing: 0) {
                            #if os(macOS)
                            // Stands in for the real submenu's back row, which macOS draws in its native menu.
                            HStack(spacing: 6) {
                                Image(systemName: "chevron.left").font(.caption.weight(.semibold))
                                Text("More").font(.subheadline.weight(.semibold))
                                Spacer()
                            }
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            Divider()
                            #endif
                            PickMenuContent(title: "More", searchNoun: nil, emptyText: nil, items: Self.contextMenuMoreItems, close: {})
                        }
                        #if os(iOS)
                        .frame(width: 280, height: 420)
                        #else
                        .frame(width: 260, height: 340)
                        #endif
                    }
                case .spaceMenuOverlay(let vaultId, let includeCalls):
                    #if os(macOS)
                    let spaceMenuScrim: Double = 0
                    let spaceMenuPadding = EdgeInsets(top: 6, leading: 16, bottom: 16, trailing: 16)
                    #else
                    let spaceMenuScrim: Double = 0.24
                    let spaceMenuPadding = EdgeInsets(top: 56, leading: 16, bottom: 16, trailing: 16)
                    #endif
                    modalCardOverlay(
                        scrim: spaceMenuScrim,
                        cornerRadius: 14,
                        alignment: .topTrailing,
                        cardPadding: spaceMenuPadding
                    ) {
                        if let vault = model.vault(vaultId) {
                            let items = SpaceMenuButton.menuItems(
                                vault: vault,
                                model: model,
                                window: window,
                                includeCalls: includeCalls
                            )
                            #if os(macOS)
                            PickMenuContent(title: vault.name, searchNoun: nil, emptyText: nil, items: items, fitContent: true, close: {})
                                .frame(width: 240)
                                .fixedSize(horizontal: false, vertical: true)
                            #else
                            PickMenuContent(title: vault.name, searchNoun: nil, emptyText: nil, items: items, close: {})
                                .frame(width: 240, height: includeCalls ? 380 : 300)
                            #endif
                        }
                    }
                case .multiSelectOverlay(let ids):
                    mainContent
                        .onChange(of: ids, initial: true) { _, next in window.previewSeedPicked = Set(next) }
                        .onDisappear { window.clearSelectionTick += 1 }
                case .editorFormattingOverlay(let cardId):
                    #if os(macOS)
                    mainContent
                        .overlay {
                            EntryOverlay(id: cardId, initialTools: true)
                        }
                    #else
                    EntrySheet(id: cardId, initialTools: true)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Theme.bg)
                    #endif
                case .reactionsOverlay:
                    modalCardOverlay(scrim: 0.22) {
                        ReactionPicker(mine: { _ in false }) { _ in }
                            .padding(14)
                    }
                case .entryPanelOverlay(let panel):
                    let isPlace: Bool = {
                        if case .place = panel { return true }
                        return false
                    }()
                    let isShare: Bool = {
                        if case .share = panel { return true }
                        return false
                    }()
                    let isDue: Bool = {
                        if case .due = panel { return true }
                        return false
                    }()
                    modalCardOverlay {
                        // PlacePicker specifies minWidth 560 / idealWidth 640 on macOS; keep compact panels content-hugging.
                        #if os(macOS)
                        EntryPanelView(panel: panel)
                            .frame(maxWidth: isPlace ? 640 : 440, maxHeight: isPlace ? 600 : (isDue ? 380 : (isShare ? 480 : 460)))
                        #else
                        EntryPanelView(panel: panel)
                            .frame(maxWidth: isPlace ? 640 : 440, maxHeight: isPlace ? 640 : (isDue ? 560 : (isShare ? 580 : 540)))
                        #endif
                    }
                case .datePickerOverlay(let vaultId):
                    modalCardOverlay {
                        #if os(macOS)
                        DatesDialog(filter: .constant(StreamFilter(vaultId: vaultId)))
                            .frame(maxWidth: 460, maxHeight: 430)
                        #else
                        DatesDialog(filter: .constant(StreamFilter(vaultId: vaultId)))
                            .frame(maxWidth: 440, maxHeight: 520)
                        #endif
                    }
                case .photoEditorOverlay(let photoId, let cardId):
                    #if os(macOS)
                    modalCardOverlay {
                        if let card = model.card(cardId) {
                            PhotoEditorSheet(photoId: photoId, card: card, facts: nil, dismiss: {})
                                .frame(width: 700, height: 660)
                        }
                    }
                    #else
                    mainContent
                        .overlay {
                            if let card = model.card(cardId) {
                                PhotoEditorSheet(photoId: photoId, card: card, facts: nil, dismiss: {})
                                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                            }
                        }
                    #endif
                case .stickerMakerOverlay:
                    modalCardOverlay {
                        #if os(macOS)
                        StickerMakerSheet(targetVaultId: nil)
                            .frame(maxWidth: 440, maxHeight: 410)
                        #else
                        StickerMakerSheet(targetVaultId: nil)
                            .frame(maxWidth: 440, maxHeight: 430)
                        #endif
                    }
                case .settingsHistory:
                    #if os(macOS)
                    HStack(spacing: 0) {
                        Sidebar()
                            .scrollContentBackground(.hidden)
                            .background(Theme.surface)
                            .frame(width: Self.macSidebarWidth)
                        Divider()
                        NavigationStack {
                            HistoryPage(initialSettings: true)
                                .environment(\.settingsBack, { window.page = .settings })
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                    .tint(Theme.accent)
                    #else
                    NavigationStack {
                        HistoryPage(initialSettings: true)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Theme.bg)
                    #endif
                case .stickerPickerOverlay(let vaultId):
                    #if os(macOS)
                    // JournalBox is centered (maxWidth: 720) inside the 1191pt detail column, so its emoji button sits ~295pt from the right window edge.
                    let trayTrailing: CGFloat = 270
                    let trayPopover = true
                    #else
                    let trayTrailing: CGFloat = 12
                    let trayPopover = false
                    #endif
                    mainContent
                        .overlay(alignment: .bottomTrailing) {
                            ZStack(alignment: .bottomTrailing) {
                                #if !os(macOS)
                                Color.black.opacity(0.16)
                                    .ignoresSafeArea()
                                #endif
                                EmojiStickersTray(
                                    vaultId: vaultId,
                                    onPickEmoji: { _ in },
                                    onPickSavedSticker: { _ in },
                                    onPickTelegramSticker: { _ in },
                                    onOrganize: { _ in },
                                    onClose: {},
                                    embeddedInPopover: trayPopover
                                )
                                #if os(macOS)
                                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.line))
                                .shadow(color: .black.opacity(0.22), radius: 16, y: 6)
                                #endif
                                .padding(.leading, 12)
                                .padding(.trailing, trayTrailing)
                                .padding(.bottom, 64)
                            }
                        }
                case .composerAddOverlay:
                    #if os(macOS)
                    // JournalBox is centered (maxWidth: 720) in the 1191pt detail column: (1191 - 720)/2 + 16 + 6 ≈ 258pt past the sidebar.
                    let addPadding = EdgeInsets(top: 16, leading: Self.macSidebarSpan + 258, bottom: 66, trailing: 16)
                    let addScrim: Double = 0
                    #else
                    let addPadding = EdgeInsets(top: 16, leading: 16, bottom: 66, trailing: 16)
                    let addScrim: Double = 0.18
                    #endif
                    modalCardOverlay(
                        scrim: addScrim,
                        cornerRadius: 14,
                        alignment: .bottomLeading,
                        cardPadding: addPadding
                    ) {
                        PickMenuContent(title: "Add to entry", searchNoun: nil, emptyText: nil, items: Self.composerAddItems, close: {})
                            .frame(width: 240, height: 310)
                    }
                case .newSpaceOverlay:
                    #if os(macOS)
                    modalCardOverlay(scrim: 0.24, cornerRadius: 14) {
                        NavigationStack {
                            NewSpacePage(done: {}, onCreatedVault: { _ in }, showCancelButton: true)
                        }
                        .frame(width: 520, height: 560)
                    }
                    #else
                    NavigationStack {
                        NewSpacePage(done: {}, onCreatedVault: { _ in }, showCancelButton: true)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Theme.bg)
                    #endif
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

    private static func resetOverlays(window: WindowState, host: CaptureHostState) {
        host.mode = .main
        window.showPalette = false
        window.paletteInitialQuery = ""
        window.openEntry = nil
        window.panel = nil
        window.previewSeedPicked = nil
        window.viewer = nil
        window.replyingTo = nil
        window.settingsRoute = nil
        window.spaceSettingsRoute = nil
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

        struct CaptureStep {
            let id: String
            let settleMs: UInt64
            let fullPage: Bool
            let navigate: @MainActor () -> Void

            init(
                _ id: String,
                settleMs: UInt64,
                fullPage: Bool = false,
                navigate: @escaping @MainActor () -> Void
            ) {
                self.id = id
                self.settleMs = settleMs
                self.fullPage = fullPage
                self.navigate = navigate
            }
        }

        let go: @MainActor (Page, SettingsPage.Route?) -> Void = { page, sRoute in
            Self.resetOverlays(window: windowState, host: hostState)
            m.addingAccount = false
            windowState.page = page
            windowState.settingsRoute = sRoute
        }
        let goSpaceSection: @MainActor (String, VaultDetail.SectionRoute?) -> Void = { vaultId, spaceRoute in
            Self.resetOverlays(window: windowState, host: hostState)
            m.addingAccount = false
            windowState.page = .spaceSettings(vaultId)
            windowState.spaceSettingsRoute = spaceRoute
        }

        let steps: [CaptureStep] = [
            CaptureStep("journal", settleMs: photoSettleMs) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
            },
            CaptureStep("board", settleMs: 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId, board: "state")), nil)
            },
            CaptureStep("today", settleMs: 700) {
                go(.journal(StreamFilter(status: .today, across: true)), nil)
            },
            CaptureStep("upcoming", settleMs: 700) {
                go(.journal(StreamFilter(status: .upcoming, across: true)), nil)
            },
            CaptureStep("calendar", settleMs: 700) {
                go(.calendar(), nil)
            },
            CaptureStep("timeline", settleMs: 700) {
                go(.timeline(), nil)
            },
            CaptureStep("photos", settleMs: liveDemo ? 2_000 : 600) {
                go(.photos(), nil)
            },
            CaptureStep("links", settleMs: 700) {
                go(.links(), nil)
            },
            CaptureStep("files", settleMs: 700) {
                go(.files(), nil)
            },
            CaptureStep("map", settleMs: mapSettleMs) {
                go(.map(), nil)
            },
            CaptureStep("spaces", settleMs: 600, fullPage: true) {
                go(.vaults, nil)
            },
            CaptureStep("space-settings", settleMs: 700, fullPage: true) {
                goSpaceSection(prepared.personalVaultId, nil)
            },
            CaptureStep("space-settings-general", settleMs: 700, fullPage: true) {
                goSpaceSection(prepared.personalVaultId, .general)
            },
            CaptureStep("space-settings-people", settleMs: 800, fullPage: true) {
                goSpaceSection(prepared.personalVaultId, .people)
            },
            CaptureStep("space-settings-privacy", settleMs: 800, fullPage: true) {
                goSpaceSection(prepared.personalVaultId, .privacy)
            },
            CaptureStep("space-settings-preferences", settleMs: 700, fullPage: true) {
                goSpaceSection(prepared.personalVaultId, .preferences)
            },
            CaptureStep("tags", settleMs: 600, fullPage: true) {
                go(.tags, nil)
            },
            CaptureStep("search", settleMs: 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                #if os(macOS)
                hostState.mode = .macSearchOverlay
                #else
                windowState.showPalette = true
                #endif
            },
            CaptureStep("archive", settleMs: 600) {
                go(.journal(StreamFilter(archived: true, across: true)), nil)
            },
            CaptureStep("templates", settleMs: 600) {
                go(.journal(StreamFilter(template: true, across: true)), nil)
            },
            CaptureStep("trash", settleMs: 600) {
                go(.trash(), nil)
            },
            CaptureStep("history", settleMs: 700) {
                go(.history(), nil)
            },
            CaptureStep("settings", settleMs: 700, fullPage: true) {
                go(.settings, nil)
            },
            CaptureStep("settings-account", settleMs: 700, fullPage: true) {
                go(.settings, .account)
            },
            CaptureStep("settings-features", settleMs: 700, fullPage: true) {
                go(.settings, .features)
            },
            CaptureStep("settings-notifications", settleMs: 700, fullPage: true) {
                go(.settings, .notifications)
            },
            CaptureStep("settings-appearance", settleMs: 700, fullPage: true) {
                go(.settings, .appearance)
            },
            CaptureStep("settings-writing", settleMs: 700, fullPage: true) {
                go(.settings, .writing)
            },
            CaptureStep("settings-stickers", settleMs: 700, fullPage: true) {
                go(.settings, .stickers)
            },
            CaptureStep("settings-privacy", settleMs: 800, fullPage: true) {
                go(.settings, .privacy)
            },
            CaptureStep("settings-data", settleMs: 800, fullPage: true) {
                go(.settings, .data)
            },
            CaptureStep("settings-feedback", settleMs: 700, fullPage: true) {
                go(.settings, .feedback)
            },
            CaptureStep("feature-context-menu", settleMs: 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .contextMenuOverlay(cardId: prepared.sampleNoteId)
            },
            CaptureStep("feature-context-menu-more", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .contextMenuMoreOverlay
            },
            CaptureStep("feature-space-menu", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                let isPhoneVariant = variantPrefix.contains("iphone")
                hostState.mode = .spaceMenuOverlay(vaultId: prepared.personalVaultId, includeCalls: isPhoneVariant)
            },
            CaptureStep("feature-shared-space", settleMs: 700) {
                if let sharedId = prepared.sharedVaultId {
                    go(.journal(StreamFilter(vaultId: sharedId)), nil)
                } else {
                    if liveDemo { XCTFail("Expected shared demo space (Family) for feature-shared-space") }
                    go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                }
            },
            CaptureStep("feature-editor-formatting", settleMs: 750) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .editorFormattingOverlay(cardId: prepared.sampleNoteId)
            },
            CaptureStep("feature-multi-select", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                let entries = m.index.live
                    .filter { $0.vaultId == prepared.personalVaultId && !$0.archived && $0.isEntry }
                    .sorted { $0.createdAt < $1.createdAt }
                // The newest two, at the foot of the journal where it opens, so the picked ones are on screen.
                let pickIds = Array(entries.suffix(2).map(\.id))
                hostState.mode = .multiSelectOverlay(pickIds.isEmpty ? [prepared.sampleNoteId] : pickIds)
            },
            CaptureStep("feature-reply-composer", settleMs: 650) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                if let sample = m.card(prepared.sampleNoteId) ?? m.index.live.first(where: { $0.vaultId == prepared.personalVaultId && $0.isEntry }) {
                    windowState.startReply(to: sample)
                }
            },
            CaptureStep("feature-reactions", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .reactionsOverlay
            },
            CaptureStep("feature-tag-picker", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .entryPanelOverlay(.tags(prepared.sampleNoteId))
            },
            CaptureStep("feature-date-picker", settleMs: 650) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .datePickerOverlay(vaultId: prepared.personalVaultId)
            },
            CaptureStep("feature-due-date-picker", settleMs: 650) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .entryPanelOverlay(.due(prepared.firstTodoId))
            },
            CaptureStep("feature-forward-picker", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .entryPanelOverlay(.forward([prepared.sampleNoteId]))
            },
            CaptureStep("feature-share-dialog", settleMs: 650) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .entryPanelOverlay(.share(prepared.sampleNoteId))
            },
            CaptureStep("feature-place-picker", settleMs: 900) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .entryPanelOverlay(.place(prepared.sampleNoteId))
            },
            CaptureStep("feature-entry-history", settleMs: 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .entryPanelOverlay(.history(prepared.sampleNoteId))
            },
            CaptureStep("feature-media-viewer", settleMs: 900) {
                go(.photos(), nil)
                if let photo = prepared.firstPhoto {
                    windowState.viewer = ViewerRequest(media: [photo.media], start: photo.media.id, vaultId: photo.vaultId, infoOpenOverride: false)
                } else if liveDemo {
                    XCTFail("Expected an unlocked demo photo for feature-media-viewer")
                }
            },
            CaptureStep("feature-photo-info", settleMs: 900) {
                go(.photos(), nil)
                if let photo = prepared.firstPhoto {
                    windowState.viewer = ViewerRequest(media: [photo.media], start: photo.media.id, vaultId: photo.vaultId, infoOpenOverride: true)
                } else if liveDemo {
                    XCTFail("Expected an unlocked demo photo for feature-photo-info")
                }
            },
            CaptureStep("feature-photo-editor", settleMs: 900) {
                go(.photos(), nil)
                if let photo = prepared.firstPhoto {
                    hostState.mode = .photoEditorOverlay(photoId: photo.media.id, cardId: photo.cardId)
                } else if liveDemo {
                    XCTFail("Expected an unlocked demo photo for feature-photo-editor")
                }
            },
            CaptureStep("feature-sticker-picker", settleMs: 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .stickerPickerOverlay(vaultId: prepared.personalVaultId)
            },
            CaptureStep("feature-sticker-maker", settleMs: 650) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .stickerMakerOverlay
            },
            CaptureStep("feature-settings-history", settleMs: 700) {
                go(.history(), nil)
                hostState.mode = .settingsHistory
            },
            CaptureStep("feature-composer-add", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .composerAddOverlay
            },
            CaptureStep("feature-search-results", settleMs: 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .searchResultsOverlay("plan")
            },
            CaptureStep("feature-command-palette", settleMs: 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                #if os(macOS)
                hostState.mode = .commandPaletteOverlay
                #else
                windowState.paletteInitialQuery = "/"
                windowState.showPalette = true
                #endif
            },
            CaptureStep("locked-space", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.lockedVaultId)), nil)
            },
            CaptureStep("disguised-locked-space", settleMs: 600) {
                if let disguisedId = prepared.disguisedLockedVaultId {
                    go(.journal(StreamFilter(vaultId: disguisedId)), nil)
                } else {
                    if liveDemo {
                        XCTFail("Expected disguised PIN-locked demo space (run scripts/screenshots/seed-screenshot-extras.mjs first)")
                    }
                    go(.journal(StreamFilter(vaultId: prepared.lockedVaultId)), nil)
                }
            },
            CaptureStep("entry-sheet", settleMs: liveDemo ? 1_400 : 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                windowState.openEntry = prepared.sampleNoteId
            },
            CaptureStep("sign-in", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .signIn
            },
            CaptureStep("reminders", settleMs: 700) {
                go(.reminders, nil)
            },
            CaptureStep("new-space", settleMs: 650) {
                go(.vaults, nil)
                hostState.mode = .newSpaceOverlay
            },
            CaptureStep("feed-space", settleMs: liveDemo ? 1_200 : 700) {
                for postId in prepared.feedPostIds {
                    m.markFeedCardUnread(postId)
                }
                if let feedVaultId = prepared.feedVaultId {
                    go(.journal(StreamFilter(sort: .newest, vaultId: feedVaultId)), nil)
                } else {
                    go(.journal(StreamFilter(sort: .newest, feeds: true, across: true)), nil)
                }
            },
            CaptureStep("feed-all-hub", settleMs: liveDemo ? 1_200 : 700) {
                for postId in prepared.feedPostIds {
                    m.markFeedCardUnread(postId)
                }
                go(.journal(StreamFilter(sort: .newest, feeds: true, across: true)), nil)
            },
            CaptureStep("feed-post-detail", settleMs: liveDemo ? 1_400 : 700, fullPage: true) {
                if let feedVaultId = prepared.feedVaultId, let feedPostId = prepared.feedPostId {
                    go(.journal(StreamFilter(sort: .newest, vaultId: feedVaultId)), nil)
                    windowState.openEntry = feedPostId
                } else {
                    go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                    windowState.openEntry = prepared.sampleNoteId
                }
            },
            CaptureStep("feed-algorithm", settleMs: 800, fullPage: true) {
                go(.settings, .feeds)
            },
        ]

        let rawFilter = (env["NOTES_SCREENSHOT_SCREENS"] ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let wantedScreens: Set<String>? = {
            let parts = rawFilter
                .components(separatedBy: CharacterSet(charactersIn: ", \n\t"))
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
            return parts.isEmpty ? nil : Set(parts)
        }()
        let activeSteps = steps.filter { step in wantedScreens.map { $0.contains(step.id.lowercased()) } ?? true }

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

            for step in activeSteps {
                print("[AppleShots] Capturing \(variantPrefix)-\(theme)/\(step.id)")
                fflush(stdout)
                // Ensure `MainView` is mounted and any prior modal/cover is dismissed before presenting the next step on iOS.
                if hostState.mode != .main
                    || windowState.showPalette
                    || windowState.openEntry != nil
                    || windowState.viewer != nil
                    || windowState.panel != nil
                {
                    Self.resetOverlays(window: windowState, host: hostState)
                    await pumpRunLoop(milliseconds: 300)
                }
                m.toast = nil
                step.navigate()
                await pumpRunLoop(milliseconds: step.settleMs)
                m.toast = nil
                await pumpRunLoop(milliseconds: 150)

                let png = try await screenCapture.capturePNG(step.fullPage)
                XCTAssertGreaterThan(png.count, 512, "Expected non-empty PNG for \(variantPrefix)-\(theme)/\(step.id)")
                let dest = variantDir.appendingPathComponent("\(step.id).png")
                try png.write(to: dest, options: .atomic)
                totalWritten += 1
            }

            // Reset modal & navigation state between Light and Dark passes cleanly.
            Self.resetOverlays(window: windowState, host: hostState)
            await pumpRunLoop(milliseconds: 300)

            func assertDistinct(_ a: String, _ b: String) throws {
                let urlA = variantDir.appendingPathComponent("\(a).png")
                let urlB = variantDir.appendingPathComponent("\(b).png")
                guard FileManager.default.fileExists(atPath: urlA.path),
                      FileManager.default.fileExists(atPath: urlB.path) else { return }
                XCTAssertNotEqual(
                    try Data(contentsOf: urlA),
                    try Data(contentsOf: urlB),
                    "Expected distinct screenshots for \(variantPrefix)-\(theme)/\(a).png vs \(b).png"
                )
            }
            try assertDistinct("journal", "settings")
            try assertDistinct("settings", "settings-appearance")
            try assertDistinct("settings-account", "settings-appearance")
            try assertDistinct("settings-appearance", "settings-privacy")
            try assertDistinct("space-settings", "space-settings-general")
            try assertDistinct("space-settings-general", "space-settings-people")
            try assertDistinct("space-settings-people", "space-settings-privacy")
            try assertDistinct("space-settings-privacy", "space-settings-preferences")
            try assertDistinct("locked-space", "disguised-locked-space")
            try assertDistinct("journal", "feature-command-palette")
            try assertDistinct("search", "feature-command-palette")
            try assertDistinct("feed-space", "feed-all-hub")
            try assertDistinct("entry-sheet", "feature-editor-formatting")
            try assertDistinct("feature-media-viewer", "feature-photo-info")
        }

        XCTAssertEqual(totalWritten, activeSteps.count * 2, "Expected all requested Light + Dark Apple screenshots")
    }

    /// Drives a single interactive flow for CI video capture (`xcrun simctl io booted recordVideo`).
    /// Guarded by `NOTES_VIDEO_FLOW` so normal `NotesTests` and screenshot runs skip it.
    func testCaptureVideoFlows() async throws {
        let env = ProcessInfo.processInfo.environment
        let flowId = (env["NOTES_VIDEO_FLOW"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        try XCTSkipIf(flowId.isEmpty, "Skipping video flow unless NOTES_VIDEO_FLOW is set")

        let demoURLString = (env["NOTES_DEMO_SERVER_URL"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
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
        DisplayPrefs.shared.theme = "light"
        hostState.colorScheme = .light

        let hostView = CaptureRootView(model: m, window: windowState, host: hostState)
        let screenCapture = try mountHost(view: hostView)
        defer { screenCapture.tearDown() }
        screenCapture.applyTheme("light")

        let goJournal: @MainActor () -> Void = {
            Self.resetOverlays(window: windowState, host: hostState)
            windowState.page = .journal(StreamFilter(vaultId: prepared.personalVaultId))
        }

        goJournal()
        await pumpRunLoop(milliseconds: 900)

        func writeStamp(_ key: String) {
            guard let path = env[key], !path.isEmpty else { return }
            let stamp = String(format: "%.3f", Date().timeIntervalSince1970)
            try? stamp.write(toFile: path, atomically: true, encoding: .utf8)
        }
        // Record exact flow boundaries so `capture-apple-videos.sh` trims away simulator launch & sync footage.
        writeStamp("NOTES_VIDEO_START_FILE")
        defer { writeStamp("NOTES_VIDEO_END_FILE") }

        switch flowId {
        case "flow-context-menu":
            hostState.mode = .contextMenuOverlay(cardId: prepared.sampleNoteId)
            await pumpRunLoop(milliseconds: 1_200)
            hostState.mode = .contextMenuMoreOverlay
            await pumpRunLoop(milliseconds: 1_300)
            hostState.mode = .contextMenuOverlay(cardId: prepared.sampleNoteId)
            await pumpRunLoop(milliseconds: 900)
            hostState.mode = .main
            await pumpRunLoop(milliseconds: 600)

        case "flow-compose-send":
            let draft = "Quick weekend packing checklist"
            let draftKey = StreamFilter(vaultId: prepared.personalVaultId).with { $0.sort = .written }.journalPath
            await pumpRunLoop(milliseconds: 500)
            // Drive visible compose -> send -> scroll -> toast redraws so VFR simctl recordVideo captures full motion.
            Drafts.shared.set("journal", draftKey, Drafts.doc(draft), onlyHere: true)
            Drafts.shared.arrived["journal:\(draftKey)", default: 0] += 1
            await pumpRunLoop(milliseconds: 800)
            Drafts.shared.set("journal", draftKey, nil, onlyHere: true)
            Drafts.shared.arrived["journal:\(draftKey)", default: 0] += 1
            m.perform { [windowState] repo in
                let created = try await repo.createNote(title: draft, content: Doc.empty, vaultId: prepared.personalVaultId)
                let createdId = created.id
                await MainActor.run { windowState.lastSaved = createdId }
            }
            await pumpRunLoop(milliseconds: 900)
            m.say("Saved")
            await pumpRunLoop(milliseconds: 500)
            m.toast = nil
            await pumpRunLoop(milliseconds: 500)

        case "flow-search-filter":
            hostState.mode = .searchResultsOverlay("")
            await pumpRunLoop(milliseconds: 700)
            hostState.mode = .searchResultsOverlay("pl")
            await pumpRunLoop(milliseconds: 500)
            hostState.mode = .searchResultsOverlay("plan")
            await pumpRunLoop(milliseconds: 1_400)
            hostState.mode = .main
            await pumpRunLoop(milliseconds: 500)

        case "flow-multi-select":
            let ids = m.index.live.filter { $0.vaultId == prepared.personalVaultId && !$0.archived && $0.isEntry }.prefix(2).map { $0.id }
            let first = ids.first ?? prepared.sampleNoteId
            hostState.mode = .multiSelectOverlay([first])
            await pumpRunLoop(milliseconds: 900)
            hostState.mode = .multiSelectOverlay(ids.isEmpty ? [first] : ids)
            await pumpRunLoop(milliseconds: 1_200)
            m.archive([first], true)
            hostState.mode = .main
            await pumpRunLoop(milliseconds: 1_100)
            m.archive([first], false)
            await pumpRunLoop(milliseconds: 900)

        case "flow-board-drag":
            windowState.page = .journal(StreamFilter(vaultId: prepared.personalVaultId, board: "state"))
            await pumpRunLoop(milliseconds: 1_300)
            if let todo = m.index.live.first(where: { $0.vaultId == prepared.personalVaultId && $0.type == .todo && !$0.archived && !$0.isDone && !$0.waiting }) {
                m.update(todo.id) { $0.waiting = true }
                await pumpRunLoop(milliseconds: 1_200)
                m.update(todo.id) { $0.waiting = false }
                await pumpRunLoop(milliseconds: 600)
            }

        case "flow-editor-rich":
            hostState.mode = .editorFormattingOverlay(cardId: prepared.sampleNoteId)
            await pumpRunLoop(milliseconds: 1_400)
            hostState.mode = .entryPanelOverlay(.tags(prepared.sampleNoteId))
            await pumpRunLoop(milliseconds: 1_200)
            hostState.mode = .main
            await pumpRunLoop(milliseconds: 500)

        case "flow-wiki-links":
            let targetTitle = m.card(prepared.sampleNoteId)?.title ?? "Welcome"
            let doc = Doc.fromText("Related to ")
            m.perform { repo in
                _ = try await repo.createNote(title: "Linked note → \(targetTitle)", content: doc, vaultId: prepared.personalVaultId)
            }
            await pumpRunLoop(milliseconds: 1_500)

        case "flow-photo-viewer":
            windowState.page = .photos()
            await pumpRunLoop(milliseconds: 1_000)
            if let photo = prepared.firstPhoto {
                windowState.viewer = ViewerRequest(media: [photo.media], start: photo.media.id, vaultId: photo.vaultId, infoOpenOverride: false)
                await pumpRunLoop(milliseconds: 1_000)
                windowState.viewer?.infoOpenOverride = true
                await pumpRunLoop(milliseconds: 1_200)
                windowState.viewer?.infoOpenOverride = false
                await pumpRunLoop(milliseconds: 400)
                windowState.viewer = nil
                await pumpRunLoop(milliseconds: 350)
            } else {
                XCTFail("Expected an unlocked demo photo for flow-photo-viewer")
            }

        case "flow-space-switcher":
            if let sharedId = prepared.sharedVaultId {
                windowState.page = .journal(StreamFilter(vaultId: sharedId))
                await pumpRunLoop(milliseconds: 1_200)
            }
            windowState.page = .journal(StreamFilter(vaultId: prepared.lockedVaultId))
            await pumpRunLoop(milliseconds: 1_200)

        case "flow-reactions-translate":
            hostState.mode = .reactionsOverlay
            await pumpRunLoop(milliseconds: 1_200)
            hostState.mode = .main
            await pumpRunLoop(milliseconds: 800)

        case "flow-reply-forward":
            if let sample = m.card(prepared.sampleNoteId) {
                windowState.startReply(to: sample)
                await pumpRunLoop(milliseconds: 1_100)
                windowState.replyingTo = nil
            }
            hostState.mode = .entryPanelOverlay(.forward([prepared.sampleNoteId]))
            await pumpRunLoop(milliseconds: 1_200)
            hostState.mode = .main

        default:
            XCTFail("Unknown NOTES_VIDEO_FLOW: \(flowId)")
        }
    }

    // MARK: - Model preparation

    private struct DemoPhoto {
        let cardId: String
        let vaultId: String
        let media: Doc.Media
    }

    private struct PreparedModel {
        let model: AppModel
        let fakeServer: FakeNotesHttpServer?
        let accountId: String
        let personalVaultId: String
        let sharedVaultId: String?
        let lockedVaultId: String
        let disguisedLockedVaultId: String?
        let feedVaultId: String?
        let feedPostId: String?
        let feedPostIds: [String]
        let sampleNoteId: String
        let firstTodoId: String
        let firstPhoto: DemoPhoto?
    }

    private func findFirstPhoto(in model: AppModel) -> DemoPhoto? {
        for card in model.index.live where !card.archived {
            for media in Doc.media(card.content) {
                if case .photo = media {
                    return DemoPhoto(cardId: card.id, vaultId: card.vaultId, media: media)
                }
            }
        }
        return nil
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

            let shared = m.vaults.first(where: { $0.name == "Family" && $0.lock != .pin })
                ?? m.vaults.first(where: { ($0.members ?? 1) > 1 && $0.lock != .pin })
            let disguisedLocked = m.vaults.first(where: { $0.lock == .pin && $0.locked_display?.mode == .disguise })
            let feedVault = m.vaults.first(where: { $0.isFeedSpace && $0.name == "Taiwan Feeds" && $0.lock != .pin })
                ?? m.vaults.first(where: { $0.isFeedSpace && $0.lock != .pin })
            let feedCards: [Card] = feedVault.map { fv in
                m.index.live.filter { $0.vaultId == fv.id && $0.isEntry && !$0.archived && $0.feed != nil }
            } ?? []
            let feedPostId = feedCards.first(where: { $0.feed?.platform.lowercased() == "ptt" })?.id
                ?? feedCards.first?.id
            let feedPostIds = feedCards.map(\.id)
            let firstTodoId = m.index.live.first(where: { $0.vaultId == personal.id && $0.type == .todo && !$0.archived && !$0.isDone })?.id
                ?? m.index.live.first(where: { $0.type == .todo && !$0.archived })?.id
                ?? sample.id

            return PreparedModel(
                model: m,
                fakeServer: nil,
                accountId: info.user.id,
                personalVaultId: personal.id,
                sharedVaultId: shared?.id,
                lockedVaultId: locked.id,
                disguisedLockedVaultId: disguisedLocked?.id,
                feedVaultId: feedVault?.id,
                feedPostId: feedPostId,
                feedPostIds: feedPostIds,
                sampleNoteId: sample.id,
                firstTodoId: firstTodoId,
                firstPhoto: findFirstPhoto(in: m)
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
        let disguisedLockedId = "v-disguised-locked"
        let disguisedLockedVault = FakeNotesHttpServer.makeVault(
            id: disguisedLockedId,
            name: "Private journal",
            ownerId: acctId,
            lock: .pin,
            pin: VaultPin.hash("1234"),
            lockedDisplay: Vault.LockedDisplay(
                mode: .disguise,
                name: "Reading list",
                icon: "📚",
                preview: "3 articles saved"
            )
        )
        let feedId = "v-taiwan-feeds"
        let feedVault = FakeNotesHttpServer.makeVault(
            id: feedId,
            name: "Taiwan Feeds",
            ownerId: acctId,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true, dcardBoards: ["tech_job"]))
        )
        let feedPostId = "demo-feed-ptt-1"
        srv.withState { st in
            st.vaults.append(lockedVault)
            st.vaults.append(disguisedLockedVault)
            st.vaults.append(feedVault)
            st.seq = 2
            st.records["locked-entry-1"] = CardRecord(
                id: "locked-entry-1",
                vault_id: lockedId,
                updated_at: 2_500,
                deleted: false,
                seq: 1,
                payload: #"{"type":"note","title":"Private reflection","tags":[],"content":{"type":"doc"}}"#
            )
            st.records[feedPostId] = CardRecord(
                id: feedPostId,
                vault_id: feedId,
                updated_at: 3_000,
                deleted: false,
                seq: 2,
                payload: #"{"type":"note","title":"[情報] 2026 Taipei Tech Meetup","tags":[],"content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Offline sample PTT post in Taiwan Feeds."}]}]},"feed":{"platform":"ptt","pttBoard":"Tech_Job","author":"taipeiDev","source":"PTT Tech_Job","url":"https://www.ptt.cc/bbs/Tech_Job/M.1700000000.A.123.html","pttPushScore":42,"pttPushLabel":"42"}}"#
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
            sharedVaultId: nil,
            lockedVaultId: lockedId,
            disguisedLockedVaultId: disguisedLockedId,
            feedVaultId: feedId,
            feedPostId: feedPostId,
            feedPostIds: [feedPostId],
            sampleNoteId: sampleId,
            firstTodoId: sampleId,
            firstPhoto: nil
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
        let capturePNG: @MainActor (Bool) async throws -> Data
        let tearDown: @MainActor () -> Void
    }

    #if os(iOS)
    private func collectScrollViews(in root: UIView, out: inout [UIScrollView]) {
        if let sv = root as? UIScrollView, !sv.isHidden, sv.alpha > 0.01, sv.bounds.width > 120, sv.bounds.height > 120 {
            out.append(sv)
        }
        for sub in root.subviews {
            collectScrollViews(in: sub, out: &out)
        }
    }

    private func findDetailScrollView(in hostWindow: UIWindow) -> UIScrollView? {
        var all: [UIScrollView] = []
        collectScrollViews(in: hostWindow, out: &all)
        let scrollable = all.filter { sv in
            let minY = -sv.adjustedContentInset.top
            let maxY = sv.contentSize.height + sv.adjustedContentInset.bottom - sv.bounds.height
            return (maxY - minY) > 16
        }
        return scrollable.max { a, b in
            let fa = a.convert(a.bounds, to: hostWindow)
            let fb = b.convert(b.bounds, to: hostWindow)
            if abs(fa.maxX - fb.maxX) > 20 { return fa.maxX < fb.maxX }
            return (fa.width * fa.height) < (fb.width * fb.height)
        }
    }
    #else
    private func collectMacScrollViews(in root: NSView, out: inout [NSScrollView]) {
        if let sv = root as? NSScrollView, !sv.isHidden, sv.bounds.width > 120, sv.bounds.height > 120 {
            out.append(sv)
        }
        for sub in root.subviews {
            collectMacScrollViews(in: sub, out: &out)
        }
    }

    private func findMacDetailScrollView(in contentView: NSView) -> NSScrollView? {
        var all: [NSScrollView] = []
        collectMacScrollViews(in: contentView, out: &all)
        let detailOnly = all.filter { sv in
            let f = sv.convert(sv.bounds, to: contentView)
            // Skip the 248pt left sidebar; pick scrollable views inside the detail pane.
            return f.midX > 260 && (sv.documentView?.frame.height ?? 0) > sv.contentView.bounds.height + 16
        }
        return detailOnly.max { a, b in
            let ha = a.documentView?.frame.height ?? 0
            let hb = b.documentView?.frame.height ?? 0
            return ha < hb
        }
    }
    #endif

    private func mountHost<V: View>(view: V) throws -> ScreenCaptureHandle {
        #if os(iOS)
        guard let scene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first
        else {
            throw NSError(domain: "ScreenshotCaptureTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "No active UIWindowScene"])
        }

        let wasAnimationsEnabled = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)

        let hostWindow = UIWindow(windowScene: scene)
        hostWindow.frame = scene.coordinateSpace.bounds
        hostWindow.windowLevel = .normal + 10
        let controller = UIHostingController(rootView: view)
        hostWindow.rootViewController = controller
        hostWindow.makeKeyAndVisible()

        let renderFrame: @MainActor () -> UIImage = {
            hostWindow.layoutIfNeeded()
            let bounds = hostWindow.bounds
            let format = UIGraphicsImageRendererFormat()
            format.scale = max(hostWindow.traitCollection.displayScale, 2.0)
            format.opaque = true
            let renderer = UIGraphicsImageRenderer(bounds: bounds, format: format)
            return renderer.image { _ in
                // Draw hostWindow (which includes any presented UIKit sheets such as EntrySheet & CommandPalette).
                hostWindow.drawHierarchy(in: bounds, afterScreenUpdates: true)
            }
        }

        return ScreenCaptureHandle(
            applyTheme: { theme in
                hostWindow.overrideUserInterfaceStyle = (theme == "dark") ? .dark : .light
            },
            capturePNG: { [weak self] fullPage in
                guard let self else {
                    throw NSError(domain: "ScreenshotCaptureTests", code: 6, userInfo: [NSLocalizedDescriptionKey: "Test deallocated"])
                }
                // Dismiss any auto-focused software keyboard before snapshotting hostWindow so UIRemoteKeyboardWindow
                // does not leave a blank 300pt inset at the bottom of the captured frame. endEditing covers hostWindow;
                // the responder-chain action also catches a first responder hosted outside it (e.g. a presented sheet).
                hostWindow.endEditing(true)
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                await self.pumpRunLoop(milliseconds: 120)
                if !fullPage {
                    let image = renderFrame()
                    guard let data = image.pngData() else {
                        throw NSError(domain: "ScreenshotCaptureTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode UIImage as PNG"])
                    }
                    return data
                }

                guard let sv = self.findDetailScrollView(in: hostWindow) else {
                    let image = renderFrame()
                    guard let data = image.pngData() else {
                        throw NSError(domain: "ScreenshotCaptureTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode UIImage as PNG"])
                    }
                    return data
                }

                let minY = -sv.adjustedContentInset.top
                if abs(sv.contentOffset.y - minY) > 2 {
                    sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: minY), animated: false)
                    await self.pumpRunLoop(milliseconds: 180)
                }

                let bounds = hostWindow.bounds
                let firstImage = renderFrame()
                let svFrame = sv.convert(sv.bounds, to: hostWindow)
                let visTop = max(svFrame.minY + sv.adjustedContentInset.top, 0)
                let visBottom = min(svFrame.maxY - sv.adjustedContentInset.bottom, bounds.height)
                let visH = visBottom - visTop
                if visH < 100 {
                    guard let data = firstImage.pngData() else {
                        throw NSError(domain: "ScreenshotCaptureTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode UIImage as PNG"])
                    }
                    return data
                }

                let maxExtraPt = min(visH * 4.0, 3_200)
                var curY = sv.contentOffset.y
                var totalExtraPt: CGFloat = 0
                var slices: [(image: UIImage, deltaPt: CGFloat)] = []

                for _ in 0..<8 {
                    let maxY = sv.contentSize.height + sv.adjustedContentInset.bottom - sv.bounds.height
                    let remaining = min(maxY - curY, maxExtraPt - totalExtraPt)
                    if remaining <= 4 { break }
                    let stepPt = min(visH * 0.85, remaining)
                    sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: curY + stepPt), animated: false)
                    await self.pumpRunLoop(milliseconds: 220)
                    let appliedY = sv.contentOffset.y
                    let deltaPt = appliedY - curY
                    if deltaPt < 2 { break }
                    let nextImage = renderFrame()
                    slices.append((image: nextImage, deltaPt: deltaPt))
                    curY = appliedY
                    totalExtraPt += deltaPt
                    if totalExtraPt >= maxExtraPt { break }
                }

                // Restore scroll offset cleanly for subsequent captures.
                sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: minY), animated: false)

                guard !slices.isEmpty else {
                    guard let data = firstImage.pngData() else {
                        throw NSError(domain: "ScreenshotCaptureTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode UIImage as PNG"])
                    }
                    return data
                }

                let bottomFooterH = max(0, bounds.height - visBottom)
                let totalH = visBottom + totalExtraPt + bottomFooterH
                let scale = firstImage.scale
                let format = UIGraphicsImageRendererFormat()
                format.scale = scale
                format.opaque = true
                let bgColor = UIColor(Theme.bg).resolvedColor(with: hostWindow.traitCollection)
                let stitched = UIGraphicsImageRenderer(size: CGSize(width: bounds.width, height: totalH), format: format).image { ctx in
                    bgColor.setFill()
                    ctx.fill(CGRect(x: 0, y: 0, width: bounds.width, height: totalH))

                    // Top frame up to visBottom.
                    ctx.cgContext.saveGState()
                    ctx.cgContext.clip(to: CGRect(x: 0, y: 0, width: bounds.width, height: visBottom))
                    firstImage.draw(at: .zero)
                    ctx.cgContext.restoreGState()

                    // Newly revealed scroll slices.
                    var cursorY = visBottom
                    let isPad = UIDevice.current.userInterfaceIdiom == .pad
                    let leftClip = isPad ? max(svFrame.minX, sv.safeAreaInsets.left, sv.adjustedContentInset.left) : 0
                    for (sliceImg, deltaPt) in slices {
                        let srcTop = max(visTop, visBottom - deltaPt)
                        let sliceH = visBottom - srcTop
                        ctx.cgContext.saveGState()
                        ctx.cgContext.clip(to: CGRect(x: leftClip, y: cursorY, width: bounds.width - leftClip, height: sliceH))
                        sliceImg.draw(at: CGPoint(x: 0, y: cursorY - srcTop))
                        ctx.cgContext.restoreGState()
                        cursorY += sliceH
                    }

                    // Bottom safe-area strip (from the last scrolled frame so top-of-page rows never repeat).
                    if bottomFooterH > 0, let lastImg = slices.last?.image {
                        ctx.cgContext.saveGState()
                        ctx.cgContext.clip(to: CGRect(x: leftClip, y: cursorY, width: bounds.width - leftClip, height: bottomFooterH))
                        lastImg.draw(at: CGPoint(x: 0, y: cursorY - visBottom))
                        ctx.cgContext.restoreGState()
                    }
                }

                guard let data = stitched.pngData() else {
                    throw NSError(domain: "ScreenshotCaptureTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode stitched UIImage as PNG"])
                }
                return data
            },
            tearDown: {
                hostWindow.isHidden = true
                hostWindow.rootViewController = nil
                UIView.setAnimationsEnabled(wasAnimationsEnabled)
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

        let snapshotWindowPNG: @MainActor () throws -> Data = {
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
        }

        return ScreenCaptureHandle(
            applyTheme: { theme in
                let appearance = NSAppearance(named: theme == "dark" ? .darkAqua : .aqua)
                nsWindow.appearance = appearance
                NSApp?.appearance = appearance
            },
            capturePNG: { [weak self] fullPage in
                guard let self else {
                    throw NSError(domain: "ScreenshotCaptureTests", code: 6, userInfo: [NSLocalizedDescriptionKey: "Test deallocated"])
                }
                if fullPage, let contentView = nsWindow.contentView, let sv = self.findMacDetailScrollView(in: contentView) {
                    let docH = sv.documentView?.frame.height ?? 0
                    let visH = sv.contentView.bounds.height
                    let extra = min(ceil(docH - visH) + 32, 2_600)
                    if extra > 20 {
                        nsWindow.setContentSize(NSSize(width: 1440, height: 900 + extra))
                        await self.pumpRunLoop(milliseconds: 350)
                        let data = try snapshotWindowPNG()
                        nsWindow.setContentSize(NSSize(width: 1440, height: 900))
                        await self.pumpRunLoop(milliseconds: 150)
                        return data
                    }
                }
                return try snapshotWindowPNG()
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
