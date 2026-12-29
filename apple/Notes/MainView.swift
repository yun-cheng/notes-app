import NotesKit
import QuickLook
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// The app's frame, as the web app's: a sidebar of spaces, pages and tags beside the page on a wide screen, and on a
/// phone the list of spaces, with no tab bar, a space or a view opening over it.
struct MainView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    #if DEBUG
    /// `-wide` at launch shows a phone the wide layout, to check the computer's pages in the simulator.
    static let forcedWide = ProcessInfo.processInfo.arguments.contains("-wide")
    #else
    static let forcedWide = false
    #endif
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif

    var body: some View {
        @Bindable var model = model
        @Bindable var window = window
        // Read here, in the body, so a change shows: a binding's own closures aren't watched.
        let panelHere = Self.panelHere(window) ? window.panel : nil
        Group {
            #if os(iOS)
            if sizeClass == .compact && !Self.forcedWide { PhoneFrame().sessionBanner() } else { WideFrame().environment(\.horizontalSizeClass, .regular) }
            #else
            WideFrame()
            #endif
        }
        // Each account starts its pages afresh: a journal kept from another account would keep its scroll offset, past
        // the end of a shorter list or short of the newest entries in a longer one.
        .id(model.accountId)
        #if os(macOS)
        .overlay {
            if let id = window.openEntry {
                if model.card(id)?.feed != nil {
                    FeedDetailOverlay(cardId: id, scrollToComments: window.openEntryScrollToComments).id(id)
                } else {
                    EntryOverlay(id: id).id(id)
                }
            }
        }
        .overlay {
            if let request = window.viewer {
                MediaViewer(request: request) { window.viewer = nil }
                    .ignoresSafeArea()
                    .preferredColorScheme(.dark)
            }
        }
        #else
        .fullScreenCover(item: $window.viewer, onDismiss: { window.flushPendingOpenEntry() }) { request in MediaViewer(request: request) { window.viewer = nil }.presentationBackground(.black) }
        .sheet(id: $window.openEntry) { id in
            if model.card(id)?.feed != nil {
                FeedPostDetailView(
                    cardId: id,
                    scrollToComments: window.openEntryScrollToComments,
                    onSelectTopic: { topic in window.pendingFeedTopic = topic }
                )
                .id(id)
                .presentationDetents([.large])
            } else {
                EntrySheet(id: id).id(id)
            }
        }
        #endif
        .sheet(isPresented: $window.showPalette, onDismiss: {
            if !window.showPalette {
                window.paletteInitialQuery = ""
            }
            window.flushPendingOpenEntry()
        }) {
            CommandPalette(initialQuery: window.paletteInitialQuery)
                .id(window.paletteInitialQuery)
        }
        .sheet(isPresented: $window.showShortcuts) { ShortcutsSheet() }
        .sheet(isPresented: $model.addingAccount) { SignInView() }
        // While an entry is open on a phone its panels (tags, dates, sharing) open from it: iOS shows one sheet at a time
        // from a view, so from here they never showed.
        .sheet(item: Binding(get: { panelHere }, set: { window.panel = $0 })) { panel in EntryPanelView(panel: panel) }
        .sheet(isPresented: $window.showJoinSheet, onDismiss: { window.joinInviteToken = nil }) {
            JoinSpaceSheet(initialToken: window.joinInviteToken)
        }
        .sheet(isPresented: $window.showNewSpace) {
            NavigationStack {
                NewSpacePage(
                    done: { window.showNewSpace = false },
                    onCreatedVault: { vaultId in
                        window.showNewSpace = false
                        if let v = model.vault(vaultId) {
                            window.page = Page.forSpace(v, locked: false)
                        } else {
                            window.page = .journal(StreamFilter(vaultId: vaultId))
                        }
                    },
                    showCancelButton: true
                )
            }
            #if os(macOS)
            .frame(minWidth: 480, minHeight: 520)
            #endif
        }
        .sheet(id: $window.joinFolderToken) { token in
            JoinFolderSheet(token: token) { window.joinFolderToken = nil }
        }
        #if os(iOS)
        .quickLookPreview($window.preview)
        // Reserve top safe area for the minimized call pill on iOS so it never covers the nav bar or bottom composer.
        .safeAreaInset(edge: .top, spacing: 0) {
            if model.calls.isInCall && model.calls.minimized {
                CallPipBar()
                    .padding(.vertical, 6)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        #endif
        .overlay(alignment: .top) {
            if let incoming = model.calls.incomingCall(for: model.accountId, model: model) {
                IncomingCallBanner(call: incoming)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .sheet(item: Binding(get: { model.calls.greenRoom }, set: { model.calls.greenRoom = $0 })) { target in
            CallGreenRoomSheet(target: target)
        }
        .overlay(alignment: .bottom) {
            VStack(spacing: 8) {
                #if os(macOS)
                if model.calls.isInCall && model.calls.minimized {
                    CallPipBar()
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                #endif
                ToastView()
            }
        }
        .modifier(FeedbackHost())
        .tint(Theme.accent)
    }
}

extension MainView {
    static func panelHere(_ window: WindowState) -> Bool {
        #if os(iOS)
        window.openEntry == nil
        #else
        true
        #endif
    }
}

extension View {
    /// A sheet shown while `id` holds something, for what it names; closing the sheet clears it.
    func sheet<Content: View>(id: Binding<String?>, onDismiss: (() -> Void)? = nil, @ViewBuilder content: @escaping (String) -> Content) -> some View {
        sheet(item: Binding(get: { id.wrappedValue.map(SheetID.init) }, set: { id.wrappedValue = $0?.id }), onDismiss: onDismiss) { content($0.id) }
    }
}

private struct SheetID: Identifiable {
    let id: String
}

struct WideFrame: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    #if os(macOS)
    @State private var detailWidth: CGFloat = 860

    private var maxTabBarWidth: CGFloat {
        // Reserve enough room for up to 6 shared-space toolbar icons, optional back button, and margins
        // (plus traffic lights + sidebar toggle when the sidebar is hidden) so trailing icons never shift.
        let reserved: CGFloat = window.sidebarHidden ? 460 : 360
        return max(120, detailWidth - reserved)
    }
    #endif

    private var columnVisibility: Binding<NavigationSplitViewVisibility> {
        Binding(
            get: { window.sidebarHidden ? .detailOnly : .all },
            set: { window.sidebarHidden = ($0 == .detailOnly) }
        )
    }

    var body: some View {
        NavigationSplitView(columnVisibility: columnVisibility) {
            Sidebar()
                .navigationSplitViewColumnWidth(min: 200, ideal: 230, max: 300)
        } detail: {
            NavigationStack {
                PageView(page: window.page, tabId: window.activeTabId)
                    #if os(macOS)
                    .toolbar(removing: window.tabs.count > 1 ? .title : nil)
                    .toolbar {
                        if window.tabs.count > 1 {
                            ToolbarItem(placement: .navigation) {
                                MacTabBar(maxWidth: maxTabBarWidth)
                            }
                            .sharedBackgroundVisibility(.hidden)
                            ToolbarSpacer(.flexible, placement: .navigation)
                        }
                    }
                    #endif
            }
            .sessionBanner()
            #if os(macOS)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { detailWidth = $0 }
            #endif
        }
    }
}

/// A page that puts the phone's Tags and vaults button at the end of its own, as the journal does, sets
/// this, and finds them in `PhoneHeader`.
struct PlacesPhoneHeader: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

/// A page that shows the sync state and the eye itself, as the journal does, sets this.
struct PlacesPageStatus: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

/// A phone's Tags and vaults button at the end of a page's own buttons, as the web orders them: a page
/// with buttons of its own puts this last among them, and marks itself with `.placesPhoneTail()`.
struct PhoneTail: View {
    @Environment(\.phoneHeader) private var header

    var body: some View {
        #if os(iOS)
        if let header { PhoneHeaderButtons(header: header) }
        #endif
    }
}

extension View {
    func placesPhoneTail() -> some View { modifier(PlacesPhoneTail()) }
}

struct PlacesPhoneTail: ViewModifier {
    @Environment(\.phoneHeader) private var header
    func body(content: Content) -> some View { content.preference(key: PlacesPhoneHeader.self, value: header != nil) }
}

/// What a page needs to show the phone's header buttons itself.
struct PhoneHeader {
    var filters: Bool
    var openFilters: () -> Void
    /// Whether the page shows the active view-only indicator, as the web's: not on Settings, Vaults, Photos, Links or Files.
    var eye = true
}

extension EnvironmentValues {
    @Entry var phoneHeader: PhoneHeader?
}

/// The sync state and (when active) the view-only indicator, shown by each page's title.
struct PageStatus: View {
    @Environment(AppModel.self) private var model
    var eye = true

    var body: some View {
        #if os(macOS)
        if model.account?.isDemo == true {
            DemoTag()
        }
        #endif
        SyncBadge()
        if eye && model.viewOnly {
            Button { model.viewOnly = false } label: {
                Label("Turn off view only", systemImage: "eye.fill")
            }
            .help("View only: nothing can be changed. Press to make changes again")
        }
    }
}

#if os(iOS)
/// The phone, as the web app's there: it opens on the list of spaces, whose switch between Spaces, More and Account is
/// its tabs, at the foot, with New note (into Quick notes) and inline title-bar Search in the title bar (hidden on
/// Account). A page picked from it, a space or a view, slides over it, without the tabs, with the back arrow to it.
struct PhoneFrame: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    /// What shows over the list: the pages it was opened through (`WindowState.trail`), then the page the app shows, each
    /// by its depth.
    enum Over: Hashable { case page(Int) }
    @State private var query = ""
    @State private var searching = false
    @AppStorage("sidebarTab") private var savedTab = ""

    /// The list of spaces shows for the bare journal: no stream mixes every space.
    static func onList(_ page: Page) -> Bool { page.filter?.mixesSpaces == true }

    var body: some View {
        // Read here, in the body, so a change shows: a binding's own closures aren't watched.
        let shownOver: [Over] = Self.onList(window.page) ? [] : (0...window.trail.count).map(Over.page)
        // Back (the arrow or the swipe from the edge) goes to the page under, as the web's: to where it was opened from.
        let over = Binding<[Over]>(get: { shownOver }, set: { path in
            for _ in 0..<max(0, shownOver.count - path.count) { window.back() }
        })
        NavigationStack(path: over) {
            // Words typed in the search field show what they find over the list, not in its place: swapping the list
            // out rebuilt the title bar, and the field in it lost the keyboard and the letters typed meanwhile.
            let finding = !query.trimmingCharacters(in: .whitespaces).isEmpty
            ZStack {
                Sidebar(phone: true, home: true, hideBottomBar: searching)
                    .opacity(finding ? 0 : 1)
                    .allowsHitTesting(!finding)
                    .accessibilityHidden(finding)
                if finding { SearchResults(query: query) }
            }
            // Placed below, before Search, as on every page. Always there, so the bar isn't rebuilt around the field.
            .preference(key: PlacesPageStatus.self, value: true)
            .phoneSidebarButton(filters: false, eye: false)
            .pageSearchBar(
                isPresented: $searching,
                when: savedTab != "account",
                query: $query,
                placeholder: "Search notes, todos and tags"
            )
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) { PageStatus(eye: false) }
                if savedTab != "account" && !searching {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { window.newNote(in: model) } label: { Label("New note", systemImage: "square.and.pencil") }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        HStack(spacing: 4) {
                            if !model.openVaults.isEmpty {
                                Button {
                                    model.lockAll()
                                    model.say("Private spaces locked")
                                } label: {
                                    Label("Lock private spaces", systemImage: "lock")
                                }
                            }
                            Button { searching = true } label: { Label("Search", systemImage: "magnifyingglass") }
                        }
                    }
                }
            }
            .onChange(of: savedTab) { _, next in
                if next == "account" {
                    searching = false
                    query = ""
                }
            }
            .navigationDestination(for: Over.self) { over in
                if case .page(let depth) = over { OverSpaces(depth: depth) }
            }
        }
    }
}

/// A page over the list of spaces on a phone, with the back arrow to it; a space, which fills the screen as a chat does,
/// has no Tags and spaces.
private struct OverSpaces: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    /// How deep: the pages it was opened through first, the page shown on top.
    let depth: Int

    var body: some View {
        let trail = window.trail
        let shown: Page? = depth == trail.count ? window.page : depth < trail.count ? trail[depth] : nil
        // Going back, the page is the one under while this one slides away: it draws nothing then, as the bare journal
        // would open the last space again on its way out.
        if let page = shown, !PhoneFrame.onList(page) {
            let isSpaceLocked = page.spaceVaultId.map { model.lockedVaults.contains($0) } ?? false
            PageView(page: page)
                .phoneSidebarButton(filters: false, eye: !isSpaceLocked && PageView.hasEye(page))
        } else {
            Theme.bg.ignoresSafeArea()
        }
    }
}

extension View {
    /// A phone's title bar, as the web's there: Tags and vaults (the sidebar's pages, groups, tags and vaults in a
    /// sheet) on the pages that have it.
    func phoneSidebarButton(filters: Bool = true, eye: Bool = true) -> some View { modifier(PhoneSidebarButton(filters: filters, eye: eye)) }
}

/// The phone's Tags and vaults button, for a page that places it itself.
struct PhoneHeaderButtons: View {
    @Environment(WindowState.self) private var window
    let header: PhoneHeader
    /// With the sync state and the eye first, for a page that has none of its own.
    var status = false

    var body: some View {
        if status { PageStatus(eye: header.eye) }
        let narrowed = window.page.filter.map { $0.tagId != nil || $0.vaultId != nil } ?? false
        if header.filters {
            Button(action: header.openFilters) { Label("Tags and spaces", systemImage: "line.3.horizontal.decrease") }
                .tint(narrowed ? Theme.accent : nil)
        }
    }
}

struct PhoneSidebarButton: ViewModifier {
    @Environment(AppModel.self) private var model
    var filters = true
    var eye = true
    @State private var open = false
    @State private var placed = false
    @State private var statusPlaced = false
    func body(content: Content) -> some View {
        let header = PhoneHeader(filters: filters, openFilters: { open = true }, eye: eye)
        content
            .environment(\.phoneHeader, header)
            .onPreferenceChange(PlacesPhoneHeader.self) { placed = $0 }
            .onPreferenceChange(PlacesPageStatus.self) { statusPlaced = $0 }
            .toolbar {
                // The sync state and eye first, a page's own buttons next, then Tags and vaults, as the web's title bar
                // on a phone.
                if !statusPlaced { ToolbarItemGroup(placement: .topBarTrailing) { PageStatus(eye: eye) } }
                // Omit the group when filters are hidden; an empty ToolbarItemGroup renders an empty glass pill on iOS 26.
                if !placed && header.filters { ToolbarItemGroup(placement: .topBarTrailing) { PhoneHeaderButtons(header: header) } }
            }
            .sheet(isPresented: $open) {
                NavigationStack { Sidebar(onPick: { open = false }, phone: true) }
                    .presentationDetents([.large])
            }
    }
}
#endif

/// The page the main column shows.
struct PageView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.phoneHeader) private var phoneHeader
    let page: Page
    var tabId: UUID? = nil

    /// Whether a page shows the eye, as the web's: where something can be changed, so not Settings, Vaults, the Map, Photos,
    /// Links or Files.
    static func hasEye(_ page: Page) -> Bool {
        switch page {
        case .settings, .vaults, .spaceSettings, .map, .photos, .links, .files: false
        default: true
        }
    }

    private var lockedPageVault: Vault? {
        guard let vid = page.spaceVaultId, model.lockedVaults.contains(vid) else { return nil }
        return model.vault(vid)
    }

    var body: some View {
        let isSpaceLocked = lockedPageVault != nil
        Group {
            if let tabId {
                content.id(tabId)
            } else {
                content
            }
        }
        .modifier(SpaceLayoutSeen(page: page))
        .toolbar {
            // As the web's by every page's title; the journal places its own, and a phone's header does there.
            // Hide non-working status/edit chrome when the space itself is locked.
            if phoneHeader == nil, page.filter == nil, !isSpaceLocked {
                ToolbarItemGroup(placement: .primaryAction) { PageStatus(eye: Self.hasEye(page)) }
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        if let locked = lockedPageVault, locked.hidden {
            Theme.bg.ignoresSafeArea()
                .task(id: locked.id) {
                    if let home = model.homeSpace {
                        window.page = .journal(StreamFilter(vaultId: home))
                    } else {
                        window.page = .journal(StreamFilter())
                    }
                }
        } else if let locked = lockedPageVault, case .journal = page {
            JournalView(filter: page.filter ?? StreamFilter(vaultId: locked.id)).id(page.filter ?? StreamFilter(vaultId: locked.id))
        } else if let locked = lockedPageVault {
            UnlockView(vault: locked)
                .pageBackground()
                .macSerifTitle(locked.resolveLockedDisplay(locked: true).name, inlineOnIOS: true)
        } else {
            switch page {
            case .journal(let filter) where filter.mixesSpaces: HomeSpace(filter: filter)
            case .journal(let filter): JournalView(filter: filter).id(filter)
            case .trash(let filter): TrashPage(initialFilter: filter).id(filter)
            case .history(let filter): HistoryPage(initialFilter: filter).id(filter)
            case .calendar(let filter): CalendarPage(initialFilter: filter).id(filter)
            case .timeline(let filter): TimelinePage(initialFilter: filter).id(filter)
            case .map(let filter): MapPage(initialFilter: filter).id(filter)
            case .photos(let filter): PhotosPage(initialFilter: filter).id(filter)
            case .links(let filter): LinksPage(initialFilter: filter).id(filter)
            case .files(let filter): FilesPage(initialFilter: filter).id(filter)
            case .spaceSettings(let id): SpaceSettingsPage(vaultId: id).id(id)
            case .tags: TagsPage()
            case .reminders: RemindersPage()
            case .vaults: VaultsPage()
            case .settings: SettingsPage()
            }
        }
    }
}

/// Marks a space seen when it's opened in another layout than the journal's, which marks its own: a space that opens as
/// Photos, Files or a map would otherwise keep its unread badge for good. Only in the layout it opens in, as looking at
/// the photos of a chat isn't reading it. The web's `useSpaceLayoutSeen`.
private struct SpaceLayoutSeen: ViewModifier {
    @Environment(AppModel.self) private var model
    let page: Page
    @State private var opened = ""

    private var vault: Vault? {
        guard let id = page.spaceVaultId, !model.lockedVaults.contains(id), let vault = model.vault(id),
              !vault.isWithheld, page.isOpeningLayout(of: vault) else { return nil }
        return vault
    }

    func body(content: Content) -> some View {
        let open = vault
        content.task(id: "\(open?.id ?? "")|\(open == nil ? 0 : model.cardsVersion)") { see(open) }
    }

    private func see(_ vault: Vault?) {
        let justOpened = opened != vault?.id ?? ""
        opened = vault?.id ?? ""
        guard let vault else { return }
        let newest = model.newest(in: vault.id)
        // Marked unread by hand while it's open, it stays so until it's opened again.
        let manual = model.isVaultManuallyUnread(vault.id)
        let counts = (vault.members ?? 1) > 1 || (vault.isChatSpace && !vault.isSavedMessages) || newest.feedAt > 0
        guard manual ? justOpened : counts && newest.at > 0 else { return }
        model.markVaultSeen(vault.id, at: newest.at > 0 ? newest.at : Repository.milliseconds(), feedAt: newest.feedAt)
    }
}

#if os(macOS)
/// Full-page reader overlay for Feed posts on macOS (dismissed with Back or Escape).
private struct FeedDetailOverlay: View {
    @Environment(WindowState.self) private var window
    let cardId: String
    var scrollToComments: Bool = false
    @FocusState private var focused: Bool

    var body: some View {
        FeedPostDetailView(
            cardId: cardId,
            scrollToComments: scrollToComments,
            onClose: { window.openEntry = nil },
            onSelectTopic: { topic in window.pendingFeedTopic = topic }
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .focusable()
        .focusEffectDisabled()
        .focused($focused)
        .onKeyPress(.escape) {
            window.openEntry = nil
            return .handled
        }
        .onAppear { focused = true }
    }
}
#endif

/// A space's settings opened from its `⋯` menu: titled "<Space> · Settings", with back arrow and space `⋯` menu.
struct SpaceSettingsPage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let vaultId: String

    var body: some View {
        let name = model.vault(vaultId)?.name ?? "Space"
        VaultDetail(
            id: vaultId,
            titleOverride: "\(name) · Settings",
            showSpaceBack: true,
            forcedSection: window.spaceSettingsRoute,
            onBackFromForcedSection: { window.spaceSettingsRoute = nil }
        )
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                SpaceMenuButton(vaultId: vaultId, here: .settings)
            }
        }
    }
}

/// The bare journal on a computer: no stream mixes every space, so it opens the space last open on this device, or
/// Quick notes, as the web's `SpaceOrSpaces`. (A phone shows its list of spaces instead.)
struct HomeSpace: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let filter: StreamFilter

    var body: some View {
        let home = model.homeSpace
        Color.clear
            .pageBackground()
            .task(id: home) {
                if let home, let vault = model.vault(home) {
                    window.page = Page.forSpace(vault, locked: model.lockedVaults.contains(home))
                } else if let home {
                    window.page = .journal(filter.with { $0.vaultId = home })
                }
            }
    }
}

/// The sidebar, as the web app's: New note, Search, the pages, tag groups with their tags, other tags, vaults, and
/// the account at the foot.
struct Sidebar: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    #endif
    var onPick: () -> Void = {}
    /// On a phone, as the web's Tags and spaces sheet: only the pages, groups, tags and spaces (New note, Search, the
    /// settings and the account are the list of spaces' Account tab).
    var phone = false
    /// The phone's first page, its list of spaces, as the web's `SpacesHome`: no Done, and a swipe across the list of
    /// spaces moves between its folders.
    var home = false
    /// Hides the bottom tab bar while search is active on iPhone so it doesn't float on top of the software keyboard.
    var hideBottomBar = false

    private func go(_ page: Page) {
        #if os(macOS)
        if NSEvent.modifierFlags.contains(.command) {
            _ = window.openTab(page, activate: true)
            onPick()
            return
        }
        #endif
        window.page = page
        onPick()
    }

    @AppStorage("sidebarTab") private var savedTab = ""
    @State private var archivedExpanded = false
    #if os(iOS)
    @ScaledMetric private var rowAvatar: CGFloat = 24
    @ScaledMetric private var rowIcon: CGFloat = 24
    #else
    private let rowAvatar: CGFloat = 24
    private let rowIcon: CGFloat = 24
    #endif

    /// The tab picked last, as the web's `shownTab`: Account is the phone's list of spaces' only, as a computer has the
    /// account at the sidebar's foot, so there it shows Spaces. No Tags tab: tags are filtered in the filter row.
    private var activeTab: String {
        if savedTab == "vaults" || savedTab == "views" || (savedTab == "account" && home) { return savedTab }
        return model.shownVaults.count > 1 || savedTab == "account" ? "vaults" : "views"
    }

    /// One row: a name with its icon and a count or accent unread badge, tinted while it's the page shown.
    private func row(_ title: String, _ icon: String, tint: Color? = nil, quiet: Bool = false, selected: Bool, count: Int = 0, badge: Int = 0, go action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                if icon.isEmpty {
                    // No icon, lined up with the names above it; a quiet link, All tags or Manage vaults, fainter.
                    Label { Text(title).foregroundStyle(quiet ? Theme.muted : Theme.text) } icon: { Color.clear.frame(width: 16) }
                } else {
                    Label { Text(title) } icon: { Image(systemName: icon).foregroundStyle(tint ?? Theme.muted) }
                }
                Spacer()
                if badge > 0 {
                    Text("\(badge)")
                        .scaledFont(11, weight: .bold)
                        .monospacedDigit()
                        .foregroundStyle(Theme.onAccent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Theme.accent))
                        .accessibilityLabel("\(badge) unread")
                } else if count > 0 {
                    Text("\(count)").foregroundStyle(Theme.muted).monospacedDigit()
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(selected ? Theme.accentSoft.clipShape(RoundedRectangle(cornerRadius: 8)) : nil)
    }

    private func row(_ d: Page.Destination, count: Int = 0, quiet: Bool = false) -> some View {
        row(d.title, quiet ? "" : d.icon, quiet: quiet, selected: window.page == d.page, count: count) { go(d.page) }
            #if os(macOS)
            .contextMenu {
                Button {
                    _ = window.openTab(d.page, activate: true)
                    onPick()
                } label: {
                    Label("Open in New Tab", systemImage: "plus.rectangle.on.rectangle")
                }
                Button {
                    openWindow(value: WindowRequest(page: d.page))
                    onPick()
                } label: {
                    Label("Open in New Window", systemImage: "macwindow.badge.plus")
                }
            }
            #endif
    }

    var body: some View {
        let index = model.index
        let archived = index.live.filter { $0.isEntry && $0.archived }.count
        let tab = activeTab
        let totalUnread = model.shownVaults.reduce(0) { $0 + model.unreadCount(for: $1) }
        // On the phone's list of spaces, a page for each folder, as a chat app's folders: a swipe across the list goes
        // to the next folder or the one before, following the finger, as the web's `useFolderSwipe` does.
        let pages = home && tab == "vaults" && model.folderTabs.count > 1
        Group {
            if home && tab == "account" {
                // Who's signed in and the others to switch to, then the settings, as the web's Account tab.
                #if os(iOS)
                SettingsPage(switcher: true).listStyle(.insetGrouped)
                #endif
            } else if pages {
                #if os(iOS)
                TabView(selection: Binding(get: { window.pickedFolder(in: model).id }, set: { id in withAnimation { window.pickedFolderId = id } })) {
                    ForEach(model.folderTabs) { f in
                        List { spacesSection(f.id) }.tag(f.id)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
                #endif
            } else {
                List {
                    if tab == "views" {
                        let primary = ["today", "reminders", "feeds", "history"]
                        let layouts = (model.isFeatureEnabled(FeatureFlags.planning) ? ["calendar", "timeline"] : []) + ["map", "photos", "links", "files"]
                        let rest = ["archive", "trash"]
                        Section {
                            ForEach(primary, id: \.self) { k in
                                let d = Page.destination(k)
                                moreRow(d, count: d.key == "reminders" ? model.entryReminders.visibleUpcomingCount(model: model) : 0)
                            }
                        }
                        Section {
                            ForEach(layouts, id: \.self) { k in
                                let d = Page.destination(k)
                                moreRow(d)
                            }
                        }
                        Section {
                            ForEach(rest, id: \.self) { k in
                                let d = Page.destination(k)
                                moreRow(d, count: d.key == "trash" ? index.trash.count : d.key == "archive" ? archived : 0)
                            }
                        }
                    } else {
                        spacesSection(window.pickedFolder(in: model).id)
                    }
                }
            }
        }
        .listStyle(.sidebar)
        #if os(iOS)
        // A phone's three tabs on the app's own ground, as its pages are, under the folder tabs too.
        .scrollContentBackground(home ? .hidden : .automatic)
        .background { if home { Theme.bg.ignoresSafeArea() } }
        .navigationTitle(home ? Self.tabLabel(tab) : phone ? "Tags and spaces" : "Notes")
        .navigationBarTitleDisplayMode(phone ? .inline : .automatic)
        #endif
        .toolbar {
            if phone && !home { ToolbarItem(placement: .confirmationAction) { Button("Done", action: onPick) } }
        }
        // The folder tabs stay pinned above the list of spaces as it scrolls, so another folder is a press away.
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 0) {
                if !phone { newNoteAndSearch }
                if tab == "vaults" { folderTabs }
            }
            .background(home ? AnyShapeStyle(Theme.bg) : AnyShapeStyle(.bar))
        }
        .safeAreaInset(edge: .bottom) {
            if !hideBottomBar {
                VStack(spacing: 0) {
                    // At the foot everywhere: on the phone's list of spaces, its tabs.
                    Divider()
                    sidebarTabs(tab: tab, totalUnread: totalUnread)
                    if !phone {
                        Divider()
                        HStack(spacing: 4) {
                            AccountBadge(onPick: onPick)
                            Button {
                                go(.settings)
                            } label: {
                                Image(systemName: "slider.horizontal.3")
                                    .scaledFont(15)
                                    .foregroundStyle(window.page == .settings ? Theme.accent : Theme.muted)
                                    .frame(width: 32, height: 32)
                                    .background(RoundedRectangle(cornerRadius: 8).fill(window.page == .settings ? Theme.accentSoft : .clear))
                            }
                            .buttonStyle(.plain)
                            .help("Settings")
                            .accessibilityLabel("Settings")
                            .padding(.trailing, 8)
                        }
                    }
                }
                .background(.bar)
            }
        }
    }

    /// The spaces in a folder, newest activity first with the pinned ones on top, and Manage spaces.
    @ViewBuilder
    private func spacesSection(_ folderId: String) -> some View {
        let previews = model.vaultPreviews()
        let activeVaults = model.shownVaults.filter { !$0.isArchived }
        let archivedVaults = model.shownVaults.filter { $0.isArchived }.sorted { a, b in
            let ta = previews[a.id]?.lastAt ?? a.archived_at ?? 0
            let tb = previews[b.id]?.lastAt ?? b.archived_at ?? 0
            return ta > tb
        }
        let sortedVaults = activeVaults.sorted { a, b in
            let pa = a.pinned_at ?? 0
            let pb = b.pinned_at ?? 0
            if (pa > 0) != (pb > 0) { return pa > 0 }
            if pa > 0 && pb > 0 && pa != pb { return pa > pb }
            let ta = previews[a.id]?.lastAt ?? 0
            let tb = previews[b.id]?.lastAt ?? 0
            if ta != tb { return ta > tb }
            return false
        }
        // The folder picked also keeps the views across spaces to its spaces (`WindowState.scoped`).
        let filteredVaults = FolderTab.spaces(in: folderId, sortedVaults, model.chatFolders)
        Section {
            ForEach(filteredVaults) { vault in
                let selected = window.page.place == "space:\(vault.id)"
                // Opens the space on its default layout (or List when locked).
                chatVaultRow(vault, preview: previews[vault.id], selected: selected) {
                    if selected { model.revisit(vault.id) }
                    go(Page.forSpace(vault, locked: model.lockedVaults.contains(vault.id)))
                }
            }
            if filteredVaults.isEmpty {
                Text("No spaces in this folder.").font(.caption).foregroundStyle(Theme.muted)
            }
        }
        if folderId == FolderTab.all && !archivedVaults.isEmpty {
            Section {
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) { archivedExpanded.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "archivebox")
                            .scaledFont(12)
                            .foregroundStyle(Theme.muted)
                        Text("Archived (\(archivedVaults.count))")
                            .scaledFont(12, weight: .semibold)
                            .foregroundStyle(Theme.muted)
                        Spacer()
                        Image(systemName: archivedExpanded ? "chevron.up" : "chevron.down")
                            .scaledFont(11, weight: .semibold)
                            .foregroundStyle(Theme.muted)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if archivedExpanded {
                    ForEach(archivedVaults) { vault in
                        let selected = window.page.place == "space:\(vault.id)"
                        chatVaultRow(vault, preview: previews[vault.id], selected: selected) {
                            go(Page.forSpace(vault, locked: model.lockedVaults.contains(vault.id)))
                        }
                    }
                }
            }
        }
    }

    /// A row in the More tab: finger-height (52pt, 17pt text) on a phone, compact on a computer.
    private func moreRow(_ d: Page.Destination, count: Int = 0) -> some View {
        if home {
            return AnyView(
                Button { go(d.page) } label: {
                    HStack(spacing: 12) {
                        Image(systemName: d.icon)
                            .scaledFont(18)
                            .foregroundStyle(Theme.muted)
                            .frame(width: rowIcon)
                        Text(d.title)
                            .scaledFont(17)
                            .foregroundStyle(Theme.text)
                        Spacer()
                        if count > 0 {
                            Text("\(count)").foregroundStyle(Theme.muted).monospacedDigit()
                        }
                        Image(systemName: "chevron.right")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(Theme.muted.opacity(0.6))
                    }
                    .frame(minHeight: 40)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            )
        }
        return AnyView(row(d, count: count))
    }

    /// A tab's name, as the phone's list of spaces is titled by the tab shown.
    static func tabLabel(_ tab: String) -> String {
        switch tab {
        case "views": "More"
        case "account": "Account"
        default: "Spaces"
        }
    }

    private func sidebarTabs(tab: String, totalUnread: Int) -> some View {
        HStack(spacing: 4) {
            sidebarTabButton("vaults", "Spaces", "square.stack.3d.up", selected: tab == "vaults", badge: totalUnread, dot: tab != "vaults" && totalUnread == 0 && window.page.filter?.vaultId != nil)
            sidebarTabButton("views", "More", "ellipsis.circle", selected: tab == "views", badge: 0, dot: false)
            // The phone's list of spaces' third tab, the account and its settings, with the account's photo for its icon.
            if home { sidebarTabButton("account", "Account", "person.crop.circle", selected: tab == "account", badge: 0, dot: Feedback.shared.unread > 0) }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
    }

    /// New note and Search, at the top of a computer's sidebar.
    private var newNoteAndSearch: some View {
        VStack(spacing: 6) {
            Button {
                window.newNote(in: model)
                onPick()
            } label: {
                Text("New note").frame(maxWidth: .infinity).padding(.vertical, 2)
            }
            .prominentOnAccent()
            Button {
                window.showPalette = true
                onPick()
            } label: {
                HStack {
                    Label("Search", systemImage: "magnifyingglass")
                    Spacer()
                    #if os(macOS)
                    Text("⌘K").font(.caption).foregroundStyle(Theme.muted)
                    #endif
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 2)
    }

    /// All, Shared, Personal and the account's own folders (with more than one space), and Edit, to the page that edits
    /// the spaces and the folders, as the web's.
    private var folderTabs: some View {
        let picked = window.pickedFolder(in: model).id
        let pills = ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                if model.shownVaults.count > 1 {
                    ForEach(model.folderTabs) { f in folderPill(f.id, f.label, active: picked == f.id) }
                }
            }
            .padding(.leading, 12)
            // Past the right-edge fade below so the last scrolled folder pill reads cleanly.
            .padding(.trailing, 20)
            .padding(.vertical, home ? 6 : 4)
        }
        .mask {
            HStack(spacing: 0) {
                Color.black
                LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 18)
            }
        }
        let newButton = Button {
            onPick()
            window.showNewSpace = true
        } label: {
            Label("New", systemImage: "plus")
                .scaledFont(12, weight: .semibold)
                .foregroundStyle(Theme.accent)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Theme.accentSoft, in: Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help("New space (notes or feed source)")
        .accessibilityLabel("New space")
        let editButton = Button("Edit") { go(.vaults) }
            .scaledFont(13, weight: .semibold)
            .foregroundStyle(Theme.accent)
            .buttonStyle(.plain)
            .padding(.trailing, 14)
            .fixedSize()
            .help("Edit spaces and folders")
            .accessibilityLabel("Edit spaces and folders")

        return Group {
            if home {
                HStack(spacing: 6) {
                    pills
                    newButton
                    editButton
                }
            } else {
                // In narrow macOS/iPad sidebars, place + New and Edit in a compact header row so All / Shared / Personal pills never clip.
                VStack(spacing: 2) {
                    HStack(spacing: 6) {
                        Text("Spaces")
                            .scaledFont(12, weight: .semibold)
                            .foregroundStyle(Theme.muted)
                            .padding(.leading, 14)
                        Spacer(minLength: 4)
                        newButton
                        editButton
                    }
                    .padding(.top, 4)
                    if model.shownVaults.count > 1 {
                        pills
                    }
                }
            }
        }
    }

    private func sidebarTabButton(_ id: String, _ label: String, _ icon: String, selected: Bool, badge: Int, dot: Bool) -> some View {
        // Per-digit horizontal overhang past the 22pt icon so 1-, 2-, and 3-character ("99+") pills sit clear of the glyph.
        let badgeOffsetX: CGFloat = badge > 99 ? 18 : badge > 9 ? 14 : 10
        let cutoutColor = selected ? Theme.accentSoft : Theme.surface
        return Button { savedTab = id } label: {
            VStack(spacing: 2) {
                Group {
                    if id == "account", let account = model.account {
                        Avatar(account: account, size: 20).clipShape(Circle()).frame(width: 22, height: 20)
                    } else {
                        Image(systemName: icon)
                            .font(.system(size: 15))
                            .frame(width: 22, height: 20)
                    }
                }
                .overlay(alignment: .topTrailing) {
                    if badge > 0 {
                        Text(badge > 99 ? "99+" : "\(badge)")
                            .font(.system(size: 9, weight: .bold))
                            .monospacedDigit()
                            .foregroundStyle(Theme.onAccent)
                            .padding(.horizontal, 4.5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Theme.accent))
                            .overlay(Capsule().stroke(cutoutColor, lineWidth: 1.5))
                            .fixedSize()
                            .offset(x: badgeOffsetX, y: -3)
                    } else if dot {
                        Circle()
                            .fill(Theme.accent)
                            .frame(width: 6, height: 6)
                            .offset(x: 4, y: -2)
                    }
                }
                Text(label)
                    .font(.system(size: 10.5, weight: selected ? .semibold : .regular))
            }
            .foregroundStyle(selected ? Theme.accent : Theme.muted)
            .frame(maxWidth: .infinity)
            .padding(.top, 6)
            .padding(.bottom, 5)
            .background(RoundedRectangle(cornerRadius: 8).fill(selected ? Theme.accentSoft : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityValue(badge > 0 ? "\(badge) unread" : dot ? "Something new" : "")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func folderPill(_ id: String, _ label: String, active: Bool) -> some View {
        Button { window.pickedFolderId = id } label: {
            Text(label)
                .scaledFont(11, weight: active ? .semibold : .medium)
                .foregroundStyle(active ? Theme.onAccent : Theme.muted)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Capsule().fill(active ? Theme.accent : Theme.surface))
                .overlay(Capsule().stroke(active ? Color.clear : Theme.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func chatVaultRow(_ vault: Vault, preview: AppModel.VaultPreview?, selected: Bool, go action: @escaping () -> Void) -> some View {
        let shared = (vault.members ?? 1) > 1
        let isLocked = model.lockedVaults.contains(vault.id)
        let display = vault.resolveLockedDisplay(locked: isLocked)
        let layoutIcon: String? = isLocked ? nil : vault.chat?.defaultLayout.flatMap { SpaceLayout(rawValue: $0)?.icon }
        let icon = (isLocked && display.showLockIcon) ? "lock" : (layoutIcon ?? (shared ? "bubble.left.and.bubble.right" : vault.isQuickNotes(of: model.accountId) ? "note.text" : "tray"))
        let badge = model.unreadCount(for: vault)
        let muted = shared && !vault.isArchived && (vault.notify?.isMuted() ?? false)
        let pinned = !vault.isArchived && (vault.pinned_at ?? 0) > 0
        let isOnline = !isLocked && !vault.isWithheld && (model.presence.onlineVaultIds.contains(vault.id) || model.telegram.isChatOnline(vaultId: vault.id))
        let tgAvatar = (!isLocked && !vault.isWithheld) ? model.telegram.presence(forVault: vault.id)?.avatarData : nil
        let togglePin = {
            let next: Int64? = pinned ? nil : Int64(Date().timeIntervalSince1970 * 1000)
            Task {
                _ = try? await VaultEncryption(model: model).save(vault, VaultChanges(pinned_at: .some(next)))
            }
        }
        let toggleArchive = {
            let next: Int64? = vault.isArchived ? nil : Int64(Date().timeIntervalSince1970 * 1000)
            let changes = next != nil && pinned
                ? VaultChanges(pinned_at: .some(nil), archived_at: .some(next))
                : VaultChanges(archived_at: .some(next))
            Task {
                do {
                    try await VaultEncryption(model: model).save(vault, changes)
                    model.say(next != nil ? "Archived “\(display.name)”" : "Unarchived “\(display.name)”")
                } catch {
                    model.say(error.localizedDescription)
                }
            }
        }
        return Button(action: action) {
            HStack(alignment: .top, spacing: 8) {
                SpaceAvatar(vault: vault, fallbackIcon: icon, telegramAvatarData: tgAvatar, size: rowAvatar, locked: isLocked, online: isOnline)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 4) {
                        Text(display.name)
                            .scaledFont(13.5, weight: badge > 0 ? .semibold : .regular)
                            .foregroundStyle(Theme.text)
                            .lineLimit(1)
                        if muted {
                            Image(systemName: "bell.slash")
                                .scaledFont(10)
                                .foregroundStyle(Theme.muted)
                                .accessibilityLabel("Muted")
                        }
                        if pinned {
                            Image(systemName: "pin.fill")
                                .scaledFont(10)
                                .foregroundStyle(Theme.accent)
                                .accessibilityLabel("Pinned")
                        }
                        Spacer(minLength: 4)
                        if let t = preview?.timeLabel, !t.isEmpty {
                            Text(t)
                                .scaledFont(10.5)
                                .foregroundStyle(Theme.muted)
                                .monospacedDigit()
                        }
                    }
                    HStack(spacing: 6) {
                        Text(preview?.preview ?? "")
                            .scaledFont(11.5)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if badge > 0 {
                            Text("\(badge)")
                                .scaledFont(10.5, weight: .bold)
                                .monospacedDigit()
                                .foregroundStyle(Theme.onAccent)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Capsule().fill(Theme.accent))
                                .accessibilityLabel("\(badge) unread")
                        }
                    }
                }
                // The line under each row starts at its name, whether a letter or an icon is before it.
                .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .contextMenu {
            #if os(macOS)
            let target = Page.forSpace(vault, locked: isLocked)
            Button {
                _ = window.openTab(target, activate: true)
                onPick()
            } label: {
                Label("Open in New Tab", systemImage: "plus.rectangle.on.rectangle")
            }
            Button {
                openWindow(value: WindowRequest(page: target))
                onPick()
            } label: {
                Label("Open in New Window", systemImage: "macwindow.badge.plus")
            }
            Divider()
            #endif
            if !vault.isArchived {
                Button(action: togglePin) {
                    Label(pinned ? "Unpin" : "Pin to top", systemImage: pinned ? "pin.slash" : "pin")
                }
            }
            Button(action: toggleArchive) {
                Label(vault.isArchived ? "Unarchive space" : "Archive space", systemImage: "archivebox")
            }
            if badge > 0 {
                Button {
                    model.markAllSeen(vault.id, at: Repository.milliseconds())
                } label: {
                    Label("Mark as read", systemImage: "checkmark.circle")
                }
            } else if !vault.isWithheld && !vault.isArchived {
                Button {
                    model.markVaultUnread(vault.id)
                } label: {
                    Label("Mark as unread", systemImage: "bubble.left.fill")
                }
            }
            if vault.isPrivate && !isLocked {
                Divider()
                Button {
                    model.lockNow(vault.id)
                    model.say("Space locked")
                } label: {
                    Label("Lock now", systemImage: "lock")
                }
            }
            if !isLocked {
                Divider()
                Button("Space settings", systemImage: "gearshape") {
                    window.page = .spaceSettings(vault.id)
                    onPick()
                }
            }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            // Not on the phone's list of spaces, where a swipe goes to another folder.
            if !home {
                Button(action: togglePin) {
                    Label(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin")
                }
                .tint(Theme.accent)
            }
        }
        .listRowBackground(selected ? Theme.accentSoft.clipShape(RoundedRectangle(cornerRadius: 8)) : nil)
    }

}

/// The account at the foot of the sidebar: who's signed in, with Settings and signing out behind it.
struct AccountBadge: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    var onPick: () -> Void = {}

    var body: some View {
        if let account = model.account {
            Menu {
                let others = model.accounts.filter { $0.id != account.id }
                if !others.isEmpty {
                    Section("Switch to") {
                        ForEach(others) { other in
                            Button("\(other.name) (\(other.email))", systemImage: "person.circle") { model.switchTo(other) }
                        }
                    }
                }
                if !model.openVaults.isEmpty { Button("Lock private spaces", action: model.lockAll) }
                Button("Add another account") { model.addingAccount = true }
                Divider()
                Button("Settings") {
                    window.page = .settings
                    onPick()
                }
                // Once the menu is gone from the picture.
                Button("Send feedback") { Task { try? await Task.sleep(for: .milliseconds(350)); Feedback.shared.here(model) } }
                Divider()
                Button(others.isEmpty ? "Sign out" : "Sign out of \(account.name)", role: .destructive, action: model.signOut)
            } label: {
                HStack(spacing: 10) {
                    Avatar(account: account, size: 30)
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(spacing: 6) {
                            Text(account.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                            if account.isDemo { DemoTag() }
                        }
                        Text(account.email).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if Feedback.shared.unread > 0 { NewDot() }
                }
                .padding(10)
                .contentShape(Rectangle())
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .background(.bar)
        }
    }
}

extension Account {
    var isDemo: Bool { email.lowercased().hasSuffix(".test") }
}

/// Marks the demo account, as the web's DEMO tag.
struct DemoTag: View {
    var body: some View {
        Text("DEMO").font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.alert)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(Capsule().fill(Theme.alert.opacity(0.18)))
            .help("The demo account on your local server")
    }
}

/// A short message at the foot of the window, with Undo when it can be taken back.
struct ToastView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window

    var body: some View {
        if let toast = model.toast {
            Group {
                if toast.choices.isEmpty { line(toast) } else { question(toast) }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 21).fill(Theme.raised).shadow(color: .black.opacity(0.18), radius: 14, y: 6))
            .padding(.horizontal, 16)
            .padding(.bottom, 90)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .task(id: toast.id) {
                guard toast.choices.isEmpty else { return }
                let wait = toast.duration ?? (toast.settings || toast.action != nil ? 7 : 5)
                try? await Task.sleep(for: .seconds(wait))
                if model.toast?.id == toast.id { model.toast = nil }
            }
        }
    }

    private func question(_ toast: Toast) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(toast.message).fixedSize(horizontal: false, vertical: true)
            FlowLayout(spacing: 13, fills: true) {
                Spacer(minLength: 0).layoutPriority(-1)
                ForEach(Array(toast.choices.enumerated()), id: \.offset) { _, choice in
                    Button {
                        model.toast = nil
                        choice.run()
                    } label: {
                        Text(choice.name).padding(.vertical, 8).contentShape(Rectangle())
                    }
                    .foregroundStyle(Theme.accent)
                }
                Button { model.toast = nil } label: { Text("Dismiss").padding(.vertical, 8).contentShape(Rectangle()) }
                    .foregroundStyle(Theme.muted)
            }
            .fontWeight(.semibold)
            .buttonStyle(.plain)
        }
        .padding(.vertical, 2)
        .frame(maxWidth: 400)
    }

    private func line(_ toast: Toast) -> some View {
        HStack(spacing: 14) {
            Text(toast.message).fixedSize(horizontal: false, vertical: true)
            if let id = toast.open {
                Button("Open") {
                    model.toast = nil
                    window.openEntry = id
                }
                .fontWeight(.semibold)
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accent)
            }
            if toast.settings {
                Button("Settings") {
                    model.toast = nil
                    window.openYourData = true
                    window.page = .settings
                }
                .fontWeight(.semibold)
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accent)
                .fixedSize()
            }
            if let action = toast.action {
                Button(action.name) {
                    model.toast = nil
                    action.run()
                }
                .fontWeight(.semibold)
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accent)
                .fixedSize()
            }
            if let copyMenu = toast.copyMenu {
                Menu {
                    CopyStyleMenuItems(current: copyMenu.current, pick: copyMenu.pick)
                } label: {
                    HStack(spacing: 3) {
                        Text("Copy as")
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.caption2)
                            .accessibilityHidden(true)
                    }
                    .fontWeight(.semibold)
                    .foregroundStyle(Theme.accent)
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .accessibilityLabel("Copy as")
                .fixedSize()
            }
            if toast.undo {
                Button("Undo") {
                    model.toast = nil
                    if let customUndo = toast.customUndo {
                        customUndo()
                    } else {
                        toast.onUndo?()
                        model.undo()
                    }
                }
                .fontWeight(.semibold)
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accent)
            }
        }
    }
}

/// Shown once the account's session has ended, or while this version is paused (`AppPause`), as the web's
/// `SessionBanner` and `PausedBanner`.
struct SessionBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.sync?.state == .signedOut {
            HStack(spacing: 10) {
                Text("Your session ended. Your notes are safe here, but they won't sync until you sign in again.")
                    .font(.callout).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button("Sign in again") { model.addingAccount = true }.buttonStyle(.bordered).fixedSize()
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(Theme.accentSoft)
            .background(Theme.bg)
            .accessibilityElement(children: .contain)
        } else if let words = AppPause.shared.words {
            HStack(spacing: 10) {
                Text(words)
                    .font(.callout).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                #if os(macOS)
                if let updates = Updates.shared {
                    Button("Update") { updates.check() }.buttonStyle(.bordered).fixedSize()
                }
                #endif
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(Theme.accentSoft)
            .background(Theme.bg)
            .accessibilityElement(children: .contain)
        }
    }
}

extension View {
    /// `SessionBanner` over it: on an iPhone or iPad a title bar doesn't move down for an inset, so it's above that.
    func sessionBanner() -> some View {
        #if os(macOS)
        safeAreaInset(edge: .top, spacing: 0) { SessionBanner() }
        #else
        VStack(spacing: 0) {
            SessionBanner()
            self
        }
        #endif
    }
}

struct SyncBadge: View {
    @Environment(AppModel.self) private var model
    @State private var showPanel = false

    private func info(_ sync: SyncEngine) -> (label: String, detail: String, icon: String, trouble: Bool) {
        let waiting = sync.pending
        let changes = waiting == 1 ? "1 change" : "\(waiting) changes"
        switch sync.state {
        case .offline:
            return (
                "Offline",
                waiting > 0
                    ? "\(changes) saved on this device will sync when you're back online."
                    : "What you write is saved on this device and syncs when you're back online.",
                "icloud.slash",
                false
            )
        case .signedOut:
            return (
                "Sign in to sync",
                waiting > 0
                    ? "\(changes) saved on this device will sync once you sign in again."
                    : "Sign in again to sync with your other devices.",
                "exclamationmark.icloud",
                true
            )
        case .error:
            return (
                "Not synced",
                waiting > 0
                    ? "\(changes) couldn't be sent. They're safe on this device, and sending them will be tried again."
                    : "The last sync didn't finish. It will be tried again.",
                "exclamationmark.icloud",
                true
            )
        case .syncing, .idle:
            if waiting > 0 {
                return ("Syncing…", "Sending \(changes) to the server.", "arrow.triangle.2.circlepath.icloud", false)
            }
            return ("Synced", "Everything on this device is on the server too, for your other devices.", "checkmark.icloud", false)
        }
    }

    var body: some View {
        if let sync = model.sync {
            let state = info(sync)
            Button { showPanel.toggle() } label: {
                Image(systemName: state.icon)
                    .foregroundStyle(state.trouble ? Theme.alert : Theme.muted)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Sync: \(state.label)")
            // A tick in a symbol is spoken as selected.
            .accessibilityRemoveTraits(.isSelected)
            .help(state.label)
            .popover(isPresented: $showPanel) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(state.label).font(.headline)
                    Text(state.detail).font(.callout).foregroundStyle(Theme.muted)
                    if let when = sync.lastSyncedAt {
                        Text("Last synced at \(when.formatted(date: .omitted, time: .shortened))")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                    if sync.state != .signedOut {
                        Button(sync.state == .syncing ? "Syncing…" : "Sync now") {
                            Task { await sync.sync() }
                        }
                        .buttonStyle(.bordered)
                        .disabled(sync.state == .syncing)
                    }
                }
                .padding(14)
                .frame(width: 260, alignment: .leading)
                .presentationCompactAdaptation(.popover)
            }
        }
    }
}
