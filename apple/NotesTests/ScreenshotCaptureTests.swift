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
    case searchResultsOverlay(String)
    case contextMenuOverlay(String)
    case contextMenuMoreOverlay(String)
    case spaceMenuOverlay(String, Bool)
    case multiSelectOverlay([String])
    case reactionsOverlay
    case entryPanelOverlay(EntryPanel)
    case datePickerOverlay(String)
    case photoEditorOverlay(String, String)
    case stickerMakerOverlay
    case settingsHistoryOverlay
    case stickerPickerOverlay(String)
    case composerAddOverlay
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

        @ViewBuilder
        private var mainContent: some View {
            #if os(macOS)
            // Render the real Sidebar + detail layout directly so macOS 26's NavigationSplitView
            // Liquid Glass (`NSGlassEffectView`) doesn't paint a solid white mask during cacheDisplay.
            HStack(spacing: 0) {
                Sidebar()
                    .scrollContentBackground(.hidden)
                    .background(Theme.surface)
                    .frame(width: 248)
                Divider()
                NavigationStack {
                    PageView(page: window.page, tabId: window.activeTabId)
                }
                .sessionBanner()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .id(model.accountId)
            .overlay { if let id = window.openEntry { EntryOverlay(id: id) } }
            .overlay { if let request = window.viewer { MediaViewer(request: request) { window.viewer = nil } } }
            .overlay(alignment: .bottom) { ToastView() }
            .tint(Theme.accent)
            #else
            MainView()
            #endif
        }

        private func spaceMenuItems(includeCalls: Bool) -> [FilterPickItem] {
            var items: [FilterPickItem] = []
            if includeCalls {
                items.append(FilterPickItem(id: "call-voice", label: "Voice call", icon: "phone", headingId: "calls", headingTitle: "Call", checked: false) {})
                items.append(FilterPickItem(id: "call-video", label: "Video call", icon: "video", headingId: "calls", headingTitle: "Call", checked: false) {})
            }
            let spaceHeadingId = includeCalls ? "space" : nil
            let spaceHeadingTitle = includeCalls ? "Space" : nil
            items.append(contentsOf: [
                FilterPickItem(id: "archive", label: "Archive", icon: "archivebox", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: false) {},
                FilterPickItem(id: "trash", label: "Trash", icon: "trash", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: false) {},
                FilterPickItem(id: "history", label: "History", icon: "clock.arrow.circlepath", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: false) {},
                FilterPickItem(id: "settings", label: "Space settings", icon: "slider.horizontal.3", headingId: "settings", headingTitle: "Settings", checked: false) {},
            ])
            return items
        }

        private let contextMenuMoreItems: [FilterPickItem] = [
            FilterPickItem(id: "retype", label: "Make it a todo", icon: "checkmark.square", headingId: "org", headingTitle: "Organize", checked: false) {},
            FilterPickItem(id: "spaces", label: "Spaces…", icon: "tray.2", headingId: "org", headingTitle: "Organize", checked: false) {},
            FilterPickItem(id: "location", label: "Add location…", icon: "mappin.and.ellipse", headingId: "org", headingTitle: "Organize", checked: false) {},
            FilterPickItem(id: "translate", label: "Translate", icon: "translate", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
            FilterPickItem(id: "share", label: "Share…", icon: "square.and.arrow.up", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
            FilterPickItem(id: "copy-link", label: "Copy link", icon: "link", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
            FilterPickItem(id: "template", label: "Save as template", icon: "doc.on.doc", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
            FilterPickItem(id: "view-only", label: "View only", icon: "eye", headingId: "tools", headingTitle: "Share & tools", checked: false) {},
        ]

        private let composerAddItems: [FilterPickItem] = [
            FilterPickItem(id: "todo", label: "Todo", icon: "checkmark.circle", checked: false) {},
            FilterPickItem(id: "photo", label: "Photo or video", icon: "photo", checked: false) {},
            FilterPickItem(id: "file", label: "Attach a file", icon: "paperclip", checked: false) {},
            FilterPickItem(id: "location", label: "Current location", icon: "mappin.and.ellipse", checked: false) {},
            FilterPickItem(id: "map", label: "Choose on map", icon: "map", checked: false) {},
        ]

        var body: some View {
            ZStack {
                switch host.mode {
                case .signIn:
                    SignInView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Theme.bg)
                case .main:
                    mainContent
                case .macSearchOverlay:
                    mainContent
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
                case .searchResultsOverlay(let query):
                    #if os(macOS)
                    mainContent
                        .overlay {
                            ZStack {
                                Color.black.opacity(0.32)
                                    .ignoresSafeArea()
                                CommandPalette(initialQuery: query)
                                    .frame(width: 580, height: 540)
                                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                                            .stroke(Theme.line, lineWidth: 1)
                                    )
                                    .shadow(color: Color.black.opacity(0.25), radius: 28, y: 12)
                            }
                        }
                    #else
                    CommandPalette(initialQuery: query)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Theme.bg)
                    #endif
                case .contextMenuOverlay(let cardId):
                    mainContent
                        .overlay {
                            ZStack {
                                Color.black.opacity(0.26)
                                    .ignoresSafeArea()
                                if let card = model.index.byId[cardId] ?? model.cards.first(where: { $0.id == cardId }) {
                                    List {
                                        EntryMenu(card: card, picked: false, onPick: {})
                                    }
                                    #if os(iOS)
                                    .listStyle(.insetGrouped)
                                    #else
                                    .listStyle(.sidebar)
                                    #endif
                                    .scrollContentBackground(.hidden)
                                    .background(Theme.surface)
                                    .frame(maxWidth: 320, maxHeight: 540)
                                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                                            .stroke(Theme.line, lineWidth: 1)
                                    )
                                    .shadow(color: Color.black.opacity(0.22), radius: 24, y: 10)
                                    .padding(20)
                                }
                            }
                        }
                case .contextMenuMoreOverlay:
                    mainContent
                        .overlay {
                            ZStack {
                                Color.black.opacity(0.26)
                                    .ignoresSafeArea()
                                PickMenuContent(title: "More", searchNoun: nil, emptyText: nil, items: contextMenuMoreItems, close: {})
                                    .frame(width: 280, height: 460)
                                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                                            .stroke(Theme.line, lineWidth: 1)
                                    )
                                    .shadow(color: Color.black.opacity(0.22), radius: 24, y: 10)
                                    .padding(20)
                            }
                        }
                case .spaceMenuOverlay(let vaultId, let includeCalls):
                    mainContent
                        .overlay(alignment: .topTrailing) {
                            ZStack(alignment: .topTrailing) {
                                Color.black.opacity(0.24)
                                    .ignoresSafeArea()
                                if let vault = model.vault(vaultId) {
                                    PickMenuContent(title: vault.name, searchNoun: nil, emptyText: nil, items: spaceMenuItems(includeCalls: includeCalls), close: {})
                                        .frame(width: 260, height: includeCalls ? 380 : 280)
                                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                                .stroke(Theme.line, lineWidth: 1)
                                        )
                                        .shadow(color: Color.black.opacity(0.22), radius: 22, y: 10)
                                        .padding(.top, 56)
                                        .padding(.trailing, 16)
                                }
                            }
                        }
                case .multiSelectOverlay(let ids):
                    mainContent
                        .overlay(alignment: .bottom) {
                            BatchBar(picked: .constant(Set(ids)), all: ids)
                                .background(Theme.surface)
                                .shadow(color: Color.black.opacity(0.18), radius: 14, y: -4)
                        }
                case .reactionsOverlay:
                    mainContent
                        .overlay {
                            ZStack {
                                Color.black.opacity(0.22)
                                    .ignoresSafeArea()
                                ReactionPicker(mine: { _ in false }) { _ in }
                                    .padding(14)
                                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                                            .stroke(Theme.line, lineWidth: 1)
                                    )
                                    .shadow(color: Color.black.opacity(0.22), radius: 22, y: 10)
                            }
                        }
                case .entryPanelOverlay(let panel):
                    mainContent
                        .overlay {
                            ZStack {
                                Color.black.opacity(0.26)
                                    .ignoresSafeArea()
                                EntryPanelView(panel: panel)
                                    .frame(maxWidth: 440, maxHeight: 560)
                                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                                            .stroke(Theme.line, lineWidth: 1)
                                    )
                                    .shadow(color: Color.black.opacity(0.24), radius: 26, y: 10)
                                    .padding(16)
                            }
                        }
                case .datePickerOverlay(let vaultId):
                    mainContent
                        .overlay {
                            ZStack {
                                Color.black.opacity(0.26)
                                    .ignoresSafeArea()
                                DatesDialog(filter: .constant(StreamFilter(vaultId: vaultId)))
                                    .frame(maxWidth: 420, maxHeight: 540)
                                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                                            .stroke(Theme.line, lineWidth: 1)
                                    )
                                    .shadow(color: Color.black.opacity(0.24), radius: 26, y: 10)
                                    .padding(16)
                            }
                        }
                case .photoEditorOverlay(let photoId, let cardId):
                    mainContent
                        .overlay {
                            if let card = model.card(cardId) {
                                PhotoEditorSheet(photoId: photoId, card: card, facts: nil, dismiss: {})
                                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                                    .background(Theme.bg)
                            }
                        }
                case .stickerMakerOverlay:
                    mainContent
                        .overlay {
                            ZStack {
                                Color.black.opacity(0.26)
                                    .ignoresSafeArea()
                                StickerMakerSheet(targetVaultId: nil)
                                    .frame(maxWidth: 460, maxHeight: 620)
                                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                                            .stroke(Theme.line, lineWidth: 1)
                                    )
                                    .shadow(color: Color.black.opacity(0.24), radius: 26, y: 10)
                                    .padding(16)
                            }
                        }
                case .settingsHistoryOverlay:
                    NavigationStack {
                        SettingsHistoryView(vaultId: nil)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Theme.bg)
                case .stickerPickerOverlay(let vaultId):
                    mainContent
                        .overlay(alignment: .bottomTrailing) {
                            ZStack(alignment: .bottomTrailing) {
                                Color.black.opacity(0.16)
                                    .ignoresSafeArea()
                                EmojiStickersTray(
                                    vaultId: vaultId,
                                    onPickEmoji: { _ in },
                                    onPickSavedSticker: { _ in },
                                    onPickTelegramSticker: { _ in },
                                    onOpenMaker: {},
                                    onOrganize: { _ in },
                                    onClose: {}
                                )
                                .padding(.horizontal, 12)
                                .padding(.bottom, 64)
                            }
                        }
                case .composerAddOverlay:
                    mainContent
                        .overlay(alignment: .bottomLeading) {
                            ZStack(alignment: .bottomLeading) {
                                Color.black.opacity(0.18)
                                    .ignoresSafeArea()
                                PickMenuContent(title: "Add to entry", searchNoun: nil, emptyText: nil, items: composerAddItems, close: {})
                                    .frame(width: 240, height: 270)
                                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                                            .stroke(Theme.line, lineWidth: 1)
                                    )
                                    .shadow(color: Color.black.opacity(0.22), radius: 22, y: 10)
                                    .padding(.leading, 16)
                                    .padding(.bottom, 66)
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

        struct CaptureStep {
            let id: String
            let settleMs: UInt64
            let fullPage: Bool
            let settingsRoute: SettingsPage.Route?
            let navigate: @MainActor () -> Void

            init(
                _ id: String,
                settleMs: UInt64,
                fullPage: Bool = false,
                settingsRoute: SettingsPage.Route? = nil,
                navigate: @escaping @MainActor () -> Void
            ) {
                self.id = id
                self.settleMs = settleMs
                self.fullPage = fullPage
                self.settingsRoute = settingsRoute
                self.navigate = navigate
            }
        }

        let go: @MainActor (Page, SettingsPage.Route?) -> Void = { page, sRoute in
            hostState.mode = .main
            windowState.showPalette = false
            windowState.openEntry = nil
            windowState.viewer = nil
            windowState.replyingTo = nil
            m.addingAccount = false
            windowState.settingsRoute = sRoute
            windowState.page = page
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
                go(.spaceSettings(prepared.personalVaultId), nil)
            },
            CaptureStep("tags", settleMs: 600, fullPage: true) {
                go(.tags, nil)
            },
            CaptureStep("search", settleMs: 700) {
                windowState.openEntry = nil
                windowState.settingsRoute = nil
                m.addingAccount = false
                windowState.page = .journal(StreamFilter(vaultId: prepared.personalVaultId))
                #if os(macOS)
                windowState.showPalette = false
                hostState.mode = .macSearchOverlay
                #else
                hostState.mode = .main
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
            CaptureStep("settings", settleMs: 700, fullPage: true, settingsRoute: nil) {
                go(.settings, nil)
            },
            CaptureStep("settings-account", settleMs: 700, fullPage: true, settingsRoute: .account) {
                go(.settings, .account)
            },
            CaptureStep("settings-notifications", settleMs: 700, fullPage: true, settingsRoute: .notifications) {
                go(.settings, .notifications)
            },
            CaptureStep("settings-appearance", settleMs: 700, fullPage: true, settingsRoute: .appearance) {
                go(.settings, .appearance)
            },
            CaptureStep("settings-writing", settleMs: 700, fullPage: true, settingsRoute: .writing) {
                go(.settings, .writing)
            },
            CaptureStep("settings-stickers", settleMs: 700, fullPage: true, settingsRoute: .stickers) {
                go(.settings, .stickers)
            },
            CaptureStep("settings-privacy", settleMs: 800, fullPage: true, settingsRoute: .privacy) {
                go(.settings, .privacy)
            },
            CaptureStep("settings-data", settleMs: 800, fullPage: true, settingsRoute: .data) {
                go(.settings, .data)
            },
            CaptureStep("settings-feedback", settleMs: 700, fullPage: true, settingsRoute: .feedback) {
                go(.settings, .feedback)
            },
            CaptureStep("feature-context-menu", settleMs: 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .contextMenuOverlay(prepared.sampleNoteId)
            },
            CaptureStep("feature-context-menu-more", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .contextMenuMoreOverlay(prepared.sampleNoteId)
            },
            CaptureStep("feature-space-menu", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                let isPhoneVariant = variantPrefix.contains("iphone")
                hostState.mode = .spaceMenuOverlay(prepared.personalVaultId, isPhoneVariant)
            },
            CaptureStep("feature-shared-space", settleMs: 700) {
                let sharedVaultId = m.vaults.first(where: { $0.name == "Family" && $0.lock != "pin" })?.id
                    ?? m.vaults.first(where: { ($0.members ?? 1) > 1 && $0.lock != "pin" })?.id
                    ?? prepared.personalVaultId
                go(.journal(StreamFilter(vaultId: sharedVaultId)), nil)
            },
            CaptureStep("feature-editor-formatting", settleMs: 750) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                windowState.openEntry = prepared.sampleNoteId
            },
            CaptureStep("feature-multi-select", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                let pickIds = m.cards.filter { $0.vaultId == prepared.personalVaultId && !$0.deleted && !$0.archived && $0.isEntry }.prefix(2).map { $0.id }
                hostState.mode = .multiSelectOverlay(pickIds.isEmpty ? [prepared.sampleNoteId] : pickIds)
            },
            CaptureStep("feature-reply-composer", settleMs: 650) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                if let sample = m.card(prepared.sampleNoteId) ?? m.cards.first(where: { $0.vaultId == prepared.personalVaultId && !$0.deleted && $0.isEntry }) {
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
                hostState.mode = .datePickerOverlay(prepared.personalVaultId)
            },
            CaptureStep("feature-due-date-picker", settleMs: 650) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                let todoId = m.cards.first(where: { $0.type == .todo && !$0.deleted && !$0.archived })?.id ?? prepared.sampleNoteId
                hostState.mode = .entryPanelOverlay(.due(todoId))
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
                UserDefaults.standard.set(false, forKey: "photoInfoOpen")
                go(.photos(), nil)
                let photoCard = m.cards.first(where: { !$0.deleted && !Doc.media($0.content).isEmpty })
                if let card = photoCard, let firstMedia = Doc.media(card.content).first {
                    windowState.viewer = ViewerRequest(media: [firstMedia], start: firstMedia.id, vaultId: card.vaultId)
                }
            },
            CaptureStep("feature-photo-info", settleMs: 900) {
                UserDefaults.standard.set(true, forKey: "photoInfoOpen")
                go(.photos(), nil)
                let photoCard = m.cards.first(where: { !$0.deleted && !Doc.media($0.content).isEmpty })
                if let card = photoCard, let firstMedia = Doc.media(card.content).first {
                    windowState.viewer = ViewerRequest(media: [firstMedia], start: firstMedia.id, vaultId: card.vaultId)
                }
            },
            CaptureStep("feature-photo-editor", settleMs: 900) {
                UserDefaults.standard.set(false, forKey: "photoInfoOpen")
                go(.photos(), nil)
                let photoCard = m.cards.first(where: { !$0.deleted && !Doc.media($0.content).isEmpty })
                if let card = photoCard, let firstMedia = Doc.media(card.content).first {
                    hostState.mode = .photoEditorOverlay(firstMedia.id, card.id)
                }
            },
            CaptureStep("feature-sticker-picker", settleMs: 700) {
                UserDefaults.standard.set(false, forKey: "photoInfoOpen")
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .stickerPickerOverlay(prepared.personalVaultId)
            },
            CaptureStep("feature-sticker-maker", settleMs: 650) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .stickerMakerOverlay
            },
            CaptureStep("feature-settings-history", settleMs: 700) {
                go(.history(), nil)
                hostState.mode = .settingsHistoryOverlay
            },
            CaptureStep("feature-composer-add", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .composerAddOverlay
            },
            CaptureStep("feature-search-results", settleMs: 700) {
                go(.journal(StreamFilter(vaultId: prepared.personalVaultId)), nil)
                hostState.mode = .searchResultsOverlay("plan")
            },
            CaptureStep("locked-space", settleMs: 600) {
                go(.journal(StreamFilter(vaultId: prepared.lockedVaultId)), nil)
            },
            CaptureStep("entry-sheet", settleMs: liveDemo ? 1_400 : 700) {
                hostState.mode = .main
                windowState.showPalette = false
                windowState.settingsRoute = nil
                m.addingAccount = false
                windowState.page = .journal(StreamFilter(vaultId: prepared.personalVaultId))
                windowState.openEntry = prepared.sampleNoteId
            },
            CaptureStep("sign-in", settleMs: 600) {
                windowState.showPalette = false
                windowState.openEntry = nil
                windowState.settingsRoute = nil
                m.addingAccount = false
                hostState.mode = .signIn
            },
        ]

        let rawFilter = (ProcessInfo.processInfo.environment["NOTES_SCREENSHOT_SCREENS"] ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let wantedScreens: Set<String>? = {
            let parts = rawFilter
                .components(separatedBy: CharacterSet(charactersIn: ", \n\t"))
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
            return parts.isEmpty ? nil : Set(parts)
        }()
        let activeSteps = steps.filter { wantedScreens == nil || wantedScreens!.contains($0.id.lowercased()) }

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
            windowState.showPalette = false
            windowState.openEntry = nil
            windowState.settingsRoute = nil
            hostState.mode = .main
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
            hostState.mode = .main
            windowState.showPalette = false
            windowState.openEntry = nil
            windowState.viewer = nil
            windowState.replyingTo = nil
            windowState.settingsRoute = nil
            windowState.page = .journal(StreamFilter(vaultId: prepared.personalVaultId))
        }

        goJournal()
        await pumpRunLoop(milliseconds: 900)

        switch flowId {
        case "flow-context-menu":
            hostState.mode = .contextMenuOverlay(prepared.sampleNoteId)
            await pumpRunLoop(milliseconds: 1_200)
            hostState.mode = .contextMenuMoreOverlay(prepared.sampleNoteId)
            await pumpRunLoop(milliseconds: 1_300)
            hostState.mode = .contextMenuOverlay(prepared.sampleNoteId)
            await pumpRunLoop(milliseconds: 900)
            hostState.mode = .main
            await pumpRunLoop(milliseconds: 600)

        case "flow-compose-send":
            let draft = "Quick weekend packing checklist"
            await pumpRunLoop(milliseconds: 600)
            m.perform { repo in
                _ = try await repo.createNote(title: draft, content: Doc.empty, vaultId: prepared.personalVaultId)
            }
            await pumpRunLoop(milliseconds: 1_400)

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
            let ids = m.cards.filter { $0.vaultId == prepared.personalVaultId && !$0.deleted && !$0.archived && $0.isEntry }.prefix(2).map { $0.id }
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
            if let todo = m.cards.first(where: { $0.vaultId == prepared.personalVaultId && $0.type == .todo && !$0.deleted && !$0.archived && !$0.waiting }) {
                m.update(todo.id) { $0.waiting = true }
                await pumpRunLoop(milliseconds: 1_200)
                m.update(todo.id) { $0.waiting = false }
                await pumpRunLoop(milliseconds: 600)
            }

        case "flow-editor-rich":
            windowState.openEntry = prepared.sampleNoteId
            await pumpRunLoop(milliseconds: 1_400)
            hostState.mode = .entryPanelOverlay(.tags(prepared.sampleNoteId))
            await pumpRunLoop(milliseconds: 1_000)
            hostState.mode = .main
            windowState.openEntry = nil
            await pumpRunLoop(milliseconds: 500)

        case "flow-wiki-links":
            m.perform { repo in
                _ = try await repo.createNote(title: "Related to [[Welcome to Notes]]", content: Doc.empty, vaultId: prepared.personalVaultId)
            }
            await pumpRunLoop(milliseconds: 1_500)

        case "flow-photo-viewer":
            UserDefaults.standard.set(false, forKey: "photoInfoOpen")
            windowState.page = .photos()
            await pumpRunLoop(milliseconds: 1_000)
            if let card = m.cards.first(where: { !$0.deleted && !Doc.media($0.content).isEmpty }),
               let firstMedia = Doc.media(card.content).first {
                windowState.viewer = ViewerRequest(media: [firstMedia], start: firstMedia.id, vaultId: card.vaultId)
                await pumpRunLoop(milliseconds: 1_000)
                UserDefaults.standard.set(true, forKey: "photoInfoOpen")
                await pumpRunLoop(milliseconds: 1_200)
                UserDefaults.standard.set(false, forKey: "photoInfoOpen")
                windowState.viewer = nil
            }

        case "flow-space-switcher":
            if let shared = m.vaults.first(where: { $0.name == "Family" && $0.lock != "pin" }) {
                windowState.page = .journal(StreamFilter(vaultId: shared.id))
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
