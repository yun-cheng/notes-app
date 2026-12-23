import NotesKit
import SwiftUI
import UserNotifications
#if os(macOS)
import AppKit
#else
import BackgroundTasks
#endif

@main
struct NotesApp: App {
    /// `-server http://localhost:5191` at launch points the app at the local dev server, for testing (through Vite,
    /// which serves the demo's photos and files as well as passing `/api` on).
    @State private var model = AppModel(site: AppBuild.site)
    @Environment(\.scenePhase) private var scenePhase

    init() {
        Crashes.watch()
        #if os(macOS)
        // Custom SwiftUI tab bar inside each window; turn off AppKit's automatic window tabbing to avoid a double tab bar.
        NSWindow.allowsAutomaticWindowTabbing = false
        #endif
    }

    var body: some Scene {
        #if os(macOS)
        WindowGroup(for: WindowRequest.self) { $request in
            WindowHost(model: model, request: request)
        } defaultValue: {
            WindowRequest(isPrimary: true)
        }
        .onChange(of: scenePhase) { _, phase in
            handleScenePhase(phase)
        }
        .defaultSize(width: 1100, height: 740)
        .commands {
            NotesCommands(model: model)
        }
        MenuBarExtra("Quick Capture", systemImage: "square.and.pencil") {
            QuickCaptureView(compact: true)
                .environment(model)
                .preferredColorScheme(DisplayPrefs.shared.colorScheme)
                .frame(width: 360, height: 420)
        }
        .menuBarExtraStyle(.window)
        #else
        WindowGroup {
            WindowHost(model: model, request: WindowRequest(isPrimary: true))
        }
        .onChange(of: scenePhase) { _, phase in
            handleScenePhase(phase)
        }
        .backgroundTask(.appRefresh(BackgroundSync.id)) { [model] in
            BackgroundSync.plan()
            await model.syncInBackground()
        }
        #endif
    }

    private func handleScenePhase(_ phase: ScenePhase) {
        if phase == .active {
            model.newDay()
            model.setLiveActive(true)
            model.telegram.ensureConnectedOnForeground()
            model.entryReminders.refresh(model: model)
            Task { await model.sync?.sync() }
            VaultActivity.watch(model)
            Task { await Feedback.shared.look(model) }
        }
        // Gone to the background, every private vault locks, as the web's do when the page is hidden.
        if phase == .background {
            model.flushTelemetry()
            model.setLiveActive(false)
            model.lockAll()
        }
        #if os(iOS)
        if phase == .inactive && DisplayPrefs.shared.lockOnSpaceLeave && VaultResignGuard.suppressionCount == 0 {
            model.lockAll()
        }
        if phase == .background { BackgroundSync.plan() }
        #endif
    }
}

/// Owns per-window navigation, tab strip, and overlay state while sharing one `AppModel` across all windows.
private struct WindowHost: View {
    let model: AppModel
    @State private var window: WindowState
    #if os(macOS)
    @Environment(\.controlActiveState) private var activeState
    #else
    @Environment(\.scenePhase) private var scenePhase
    #endif

    init(model: AppModel, request: WindowRequest) {
        self.model = model
        _window = State(initialValue: WindowState(initialPage: request.page, persistsTabs: request.isPrimary))
    }

    var body: some View {
        RootView()
            .environment(model)
            .environment(window)
            .focusedSceneValue(\.windowState, window)
            .preferredColorScheme(DisplayPrefs.shared.colorScheme)
            #if os(iOS)
            .overlay {
                if scenePhase != .active && (!model.openVaults.isEmpty || model.scrubbingLock) {
                    Theme.bg
                        .ignoresSafeArea()
                        .allowsHitTesting(false)
                }
            }
            #endif
            .onAppear {
                window.attach(to: model)
                model.markWindowActive(window)
            }
            .onDisappear {
                window.detach()
            }
            .onChange(of: model.accountId) { _, _ in
                window.syncAccount(model: model)
            }
            .onChange(of: model.loaded) { _, _ in
                window.syncAccount(model: model)
            }
            #if os(macOS)
            .onChange(of: activeState) { _, state in
                if state == .key {
                    model.markWindowActive(window)
                }
            }
            #endif
            .task {
                AppModel.sharedCaptureModel = model
                model.startAppServicesIfNeeded {
                    DisplayPrefs.shared.applyMacAppearance()
                    #if os(macOS)
                    Updates.shared?.start()
                    #endif
                    UNUserNotificationCenter.current().delegate = ReminderDelegate.shared
                    ReminderDelegate.shared.open = { [weak model] id in
                        guard let model else { return }
                        if let lockedVid = model.index.lockedCards[id], model.vault(lockedVid)?.hidden == true { return }
                        model.activeWindow?.openEntry = id
                    }
                    ReminderDelegate.shared.openVault = { [weak model] vaultId in
                        guard let model else { return }
                        if let v = model.vault(vaultId), v.hidden && model.lockedVaults.contains(vaultId) { return }
                        model.activeWindow?.page = .journal(StreamFilter(vaultId: vaultId))
                    }
                    // From launch too: an app that opens already active never sees the phase change to it below.
                    VaultActivity.watch(model)
                }
            }
            .onOpenURL { url in
                guard let link = Aliases.parseDeepLink(url) else {
                    Task { await model.sync?.sync() }
                    return
                }
                switch link {
                case .join(let token):
                    window.joinInviteToken = token
                    window.showJoinSheet = true
                case .joinFolder(let token):
                    window.joinFolderToken = token
                case .callInvite(let token):
                    window.callInviteToken = token
                case .entry(let id):
                    Task {
                        await model.sync?.sync()
                        await model.caughtUp()
                        if let card = model.card(id) {
                            window.page = .journal(StreamFilter(vaultId: card.vaultId))
                        }
                        window.openEntry = id
                    }
                case .capture(let title, let text, let url, let vault, let todo):
                    window.pendingCapture = QuickCapturePayload(title: title, text: text, url: url, vault: vault, todo: todo)
                }
            }
            .sheet(item: $window.pendingCapture) { payload in
                QuickCaptureSheet(payload: payload)
                    .id(payload.id)
                    .environment(model)
            }
    }
}

#if os(macOS)
private struct NotesCommands: Commands {
    let model: AppModel
    @FocusedValue(\.windowState) private var focusedWindow
    @Environment(\.openWindow) private var openWindow

    private var target: WindowState? { focusedWindow ?? model.activeWindow }

    var body: some Commands {
        CommandGroup(after: .appInfo) {
            if let updates = Updates.shared { CheckForUpdatesButton(updates: updates) }
        }
        CommandGroup(replacing: .newItem) {
            Button("New Note") {
                target?.newNote(in: model)
            }
            .keyboardShortcut("n")
            .disabled(model.phase != .signedIn)

            Button("New Tab") {
                _ = target?.openNewTab(in: model)
            }
            .keyboardShortcut("t")
            .disabled(model.phase != .signedIn)

            Button("Reopen Closed Tab") {
                _ = target?.reopenClosedTab()
            }
            .keyboardShortcut("t", modifiers: [.command, .shift])
            .disabled(model.phase != .signedIn || !(target?.canReopenClosedTab ?? false))

            Divider()

            Button("New Window") {
                openWindow(value: WindowRequest())
            }
            .keyboardShortcut("n", modifiers: [.command, .shift])
        }
        CommandGroup(replacing: .saveItem) {
            let hasMultipleTabs = (target?.tabs.count ?? 0) > 1
            Button(hasMultipleTabs ? "Close Tab" : "Close Window") {
                if let w = target, NSApp.keyWindow?.sheetParent == nil, w.tabs.count > 1 {
                    _ = w.closeTab(w.activeTabId)
                } else {
                    NSApp.keyWindow?.performClose(nil)
                }
            }
            .keyboardShortcut("w")

            Button("Close Window") {
                NSApp.keyWindow?.performClose(nil)
            }
            .keyboardShortcut("w", modifiers: [.command, .shift])
        }
        // Cmd+Z undoes the last change anywhere in the app, as on the web, except while typing in a text field,
        // which keeps its own undo.
        CommandGroup(replacing: .undoRedo) {
            Button("Undo") {
                if let text = NSApp.keyWindow?.firstResponder as? NSTextView, text.isEditable { text.undoManager?.undo() } else { model.undo() }
            }
            .keyboardShortcut("z")
            Button("Redo") {
                if let text = NSApp.keyWindow?.firstResponder as? NSTextView, text.isEditable { text.undoManager?.redo() } else { model.redo() }
            }
            .keyboardShortcut("z", modifiers: [.command, .shift])
        }
        // Cmd+V in a text field pastes there; elsewhere in the journal what's pasted goes to the writing box to look
        // over before saving, as on the web (entries copied from the journal come back whole there).
        CommandGroup(replacing: .pasteboard) {
            Button("Cut") { NSApp.sendAction(#selector(NSText.cut(_:)), to: nil, from: nil) }.keyboardShortcut("x")
            Button("Copy") { NSApp.sendAction(#selector(NSText.copy(_:)), to: nil, from: nil) }.keyboardShortcut("c")
            Button("Paste") {
                if Feedback.shared.pastePicture() { return }
                guard let w = target else {
                    NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: nil)
                    return
                }
                if case .journal = w.page, w.openEntry == nil, JournalBox.clipboardHasPictureOrFile() {
                    w.pastePictureToBox += 1
                } else if (NSApp.keyWindow?.firstResponder as? NSTextView)?.isEditable == true {
                    NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: nil)
                } else if case .journal = w.page, w.openEntry == nil, let text = NSPasteboard.general.string(forType: .string), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    w.pastedToBox = text
                } else {
                    NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: nil)
                }
            }
            .keyboardShortcut("v")
            Button("Select All") { NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil) }.keyboardShortcut("a")
        }
        CommandGroup(replacing: .help) {
            Button("Send Feedback…") { Feedback.shared.here(model) }.disabled(model.phase != .signedIn)
        }
        CommandGroup(after: .textEditing) {
            Button("Search…") { target?.showPalette = true }
                .keyboardShortcut("k")
                .disabled(model.phase != .signedIn)

            Button("Lock Private Spaces") {
                model.lockAll()
                model.say("Private spaces locked")
            }
            .keyboardShortcut("l", modifiers: [.command, .shift])
            .disabled(model.phase != .signedIn || model.openVaults.isEmpty)
        }
        CommandGroup(after: .sidebar) {
            Button((target?.sidebarHidden ?? DisplayPrefs.shared.sidebarHidden) ? "Show Sidebar" : "Hide Sidebar") {
                if let w = target {
                    w.sidebarHidden.toggle()
                } else {
                    DisplayPrefs.shared.sidebarHidden.toggle()
                }
            }
            .keyboardShortcut("\\", modifiers: .command)
        }
        CommandGroup(after: .windowList) {
            let multipleTabs = (target?.tabs.count ?? 0) > 1
            Button("Show Previous Tab") {
                target?.selectRelativeTab(-1)
            }
            .keyboardShortcut("[", modifiers: [.command, .shift])
            .disabled(!multipleTabs)

            Button("Show Next Tab") {
                target?.selectRelativeTab(1)
            }
            .keyboardShortcut("]", modifiers: [.command, .shift])
            .disabled(!multipleTabs)

            Divider()

            Button("Duplicate Tab") {
                if let w = target { _ = w.duplicateTab(w.activeTabId) }
            }
            .disabled(model.phase != .signedIn || target == nil)

            Button("Move Tab to New Window") {
                if let w = target {
                    let moved = w.page
                    openWindow(value: WindowRequest(page: moved))
                    _ = w.closeTab(w.activeTabId)
                }
            }
            .disabled(!multipleTabs)

            Button("Close Other Tabs") {
                if let w = target { w.closeOtherTabs(keeping: w.activeTabId) }
            }
            .disabled(!multipleTabs)

            Menu("Select Tab") {
                ForEach(1...9, id: \.self) { n in
                    Button(n == 9 ? "Last Tab" : "Tab \(n)") {
                        target?.selectTabShortcut(n)
                    }
                    .keyboardShortcut(KeyEquivalent(Character("\(n)")), modifiers: .command)
                    .disabled(!multipleTabs)
                }
            }
        }
    }
}
#endif

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window

    /// A joined call shows its full stage unless it's minimized or a guest link's lobby is open over it.
    private var wantsCallStage: Bool {
        model.calls.isInCall && !model.calls.minimized && window.callInviteToken == nil
    }

    var body: some View {
        @Bindable var window = window
        Group {
            switch model.phase {
            case .loading: ProgressView()
            case .signedOut: SignInView()
            case .signedIn:
                MainView()
                    .onAppear { model.startPeriodicSyncIfNeeded() }
            }
        }
        .sheet(id: $window.callInviteToken) { token in
            GuestCallSheet(token: token)
        }
        #if os(iOS)
        .fullScreenCover(isPresented: Binding(get: { wantsCallStage }, set: { if !$0 { model.calls.minimized = true } })) {
            CallStageView()
        }
        #else
        // Only the active window shows the stage, so a call never opens one sheet per window.
        .sheet(isPresented: Binding(
            get: { wantsCallStage && (model.activeWindow == nil || model.activeWindow === window) },
            set: { if !$0 { model.calls.minimized = true } }
        )) {
            CallStageView()
        }
        #endif
        .overlay(alignment: .bottom) {
            if model.phase != .signedIn && model.calls.isInCall && model.calls.minimized {
                CallPipBar()
                    .padding(.bottom, 16)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
    }
}
