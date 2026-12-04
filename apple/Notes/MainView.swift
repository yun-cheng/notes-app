import NotesKit
import QuickLook
import SwiftUI

/// The app's frame, as the web app's: a sidebar of spaces, pages and tags beside the page on a wide screen, and on a
/// phone the list of spaces, with no tab bar, a space or a view opening over it.
struct MainView: View {
    @Environment(AppModel.self) private var model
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
        // Read here, in the body, so a change shows: a binding's own closures aren't watched.
        let panelHere = Self.panelHere(model) ? model.panel : nil
        Group {
            #if os(iOS)
            if sizeClass == .compact && !Self.forcedWide { PhoneFrame() } else { WideFrame().environment(\.horizontalSizeClass, .regular) }
            #else
            WideFrame()
            #endif
        }
        // Each account starts its pages afresh: a journal kept from another account would keep its scroll offset, past
        // the end of a shorter list or short of the newest entries in a longer one.
        .id(model.accountId)
        #if os(macOS)
        .overlay { if let id = model.openEntry { EntryOverlay(id: id) } }
        .overlay { if let request = model.viewer { MediaViewer(request: request) { model.viewer = nil } } }
        #else
        .fullScreenCover(item: $model.viewer) { request in MediaViewer(request: request) { model.viewer = nil }.presentationBackground(.clear) }
        .sheet(id: $model.openEntry) { id in EntrySheet(id: id) }
        #endif
        .sheet(isPresented: $model.showPalette) { CommandPalette() }
        .sheet(isPresented: $model.addingAccount) { SignInView() }
        // While an entry is open on a phone its panels (tags, dates, sharing) open from it: iOS shows one sheet at a time
        // from a view, so from here they never showed.
        .sheet(item: Binding(get: { panelHere }, set: { model.panel = $0 })) { panel in EntryPanelView(panel: panel) }
        #if os(iOS)
        .quickLookPreview($model.preview)
        #endif
        .overlay(alignment: .bottom) { ToastView() }
        .tint(Theme.accent)
    }
}

extension MainView {
    static func panelHere(_ model: AppModel) -> Bool {
        #if os(iOS)
        model.openEntry == nil
        #else
        true
        #endif
    }
}

extension View {
    /// A sheet shown while `id` holds something, for what it names; closing the sheet clears it.
    func sheet<Content: View>(id: Binding<String?>, @ViewBuilder content: @escaping (String) -> Content) -> some View {
        sheet(item: Binding(get: { id.wrappedValue.map(SheetID.init) }, set: { id.wrappedValue = $0?.id })) { content($0.id) }
    }
}

private struct SheetID: Identifiable {
    let id: String
}

struct WideFrame: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        NavigationSplitView {
            Sidebar()
                .navigationSplitViewColumnWidth(min: 200, ideal: 230, max: 300)
        } detail: {
            NavigationStack { PageView(page: model.page) }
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
    /// Whether the page shows the eye, as the web's: not on Settings, Vaults, Photos, Links or Files.
    var eye = true
}

extension EnvironmentValues {
    @Entry var phoneHeader: PhoneHeader?
}

/// The sync state and the eye, as the web shows them by every page's title (the eye where something can be changed).
struct PageStatus: View {
    @Environment(AppModel.self) private var model
    var eye = true

    var body: some View {
        SyncBadge()
        if eye {
            Button { model.viewOnly.toggle() } label: {
                Label(model.viewOnly ? "Turn off view only" : "View only", systemImage: model.viewOnly ? "eye.fill" : "eye")
            }
            .help("View only: read without changing anything by mistake")
        }
    }
}

#if os(iOS)
/// The phone, as the web app's there: it opens on the list of spaces, whose switch between Spaces, Views, Tags and
/// Account is its tabs, at the foot, with search pulled down from under the title and New note (into Quick notes) in the
/// title bar (New note but for on Account). A page picked from it, a space or a view, slides over it, without the tabs, with the
/// back arrow to it.
struct PhoneFrame: View {
    @Environment(AppModel.self) private var model
    /// What shows over the list: the pages it was opened through (`AppModel.trail`), then the page the app shows, each
    /// by its depth.
    enum Over: Hashable { case page(Int) }
    @State private var query = ""
    @AppStorage("sidebarTab") private var savedTab = ""

    /// The list of spaces shows for the bare journal: no stream mixes every space.
    static func onList(_ page: Page) -> Bool { page.filter?.mixesSpaces == true }

    var body: some View {
        // Read here, in the body, so a change shows: a binding's own closures aren't watched.
        let shownOver: [Over] = Self.onList(model.page) ? [] : (0...model.trail.count).map(Over.page)
        // Back (the arrow or the swipe from the edge) goes to the page under, as the web's: to where it was opened from.
        let over = Binding<[Over]>(get: { shownOver }, set: { path in
            for _ in 0..<max(0, shownOver.count - path.count) { model.back() }
        })
        NavigationStack(path: over) {
            Group {
                // Words typed in the search field show what they find in the list's place.
                if query.trimmingCharacters(in: .whitespaces).isEmpty {
                    Sidebar(phone: true, home: true)
                } else {
                    SearchResults(query: query).navigationTitle("Spaces")
                }
            }
            .phoneSidebarButton(filters: false, eye: false)
            // Pulled down from under the title, as Apple's apps search a list with tabs below it. It stays on the Account
            // tab, unlike the web's: put back after it, iOS moves the field to the foot of the screen.
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .automatic), prompt: "Search notes, todos and tags")
            .toolbar {
                if savedTab != "account" {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(action: model.newNote) { Label("New note", systemImage: "square.and.pencil") }
                    }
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
    /// How deep: the pages it was opened through first, the page shown on top.
    let depth: Int

    var body: some View {
        let trail = model.trail
        let shown: Page? = depth == trail.count ? model.page : depth < trail.count ? trail[depth] : nil
        // Going back, the page is the one under while this one slides away: it draws nothing then, as the bare journal
        // would open the last space again on its way out.
        if let page = shown, !PhoneFrame.onList(page) {
            let space = page.filter?.vaultId != nil
            PageView(page: page)
                .phoneSidebarButton(filters: !space && ![Page.tags, .vaults, .settings].contains(page), eye: PageView.hasEye(page))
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
    @Environment(AppModel.self) private var model
    let header: PhoneHeader
    /// With the sync state and the eye first, for a page that has none of its own.
    var status = false

    var body: some View {
        if status { PageStatus(eye: header.eye) }
        let narrowed = model.page.filter.map { $0.tagId != nil || $0.vaultId != nil } ?? false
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
                if !placed { ToolbarItemGroup(placement: .topBarTrailing) { PhoneHeaderButtons(header: header) } }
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
    @Environment(\.phoneHeader) private var phoneHeader
    let page: Page

    /// Whether a page shows the eye, as the web's: where something can be changed, so not Settings, Vaults, Photos,
    /// Links or Files.
    static func hasEye(_ page: Page) -> Bool { ![Page.settings, .vaults, .photos, .links, .files].contains(page) }

    var body: some View {
        content
            .toolbar {
                // As the web's by every page's title; the journal places its own, and a phone's header does there.
                if phoneHeader == nil, page.filter == nil {
                    ToolbarItemGroup(placement: .primaryAction) { PageStatus(eye: Self.hasEye(page)) }
                }
            }
    }

    @ViewBuilder
    private var content: some View {
        switch page {
        case .journal(let filter) where filter.mixesSpaces: HomeSpace(filter: filter)
        case .journal(let filter): JournalView(filter: filter).id(filter)
        case .trash: TrashPage()
        case .history: HistoryPage()
        case .calendar: CalendarPage()
        case .timeline: TimelinePage()
        case .photos: PhotosPage()
        case .links: LinksPage()
        case .files: FilesPage()
        case .tags: TagsPage()
        case .vaults: VaultsPage()
        case .settings: SettingsPage()
        }
    }
}

/// The bare journal on a computer: no stream mixes every space, so it opens the space last open on this device, or
/// Quick notes, as the web's `SpaceOrSpaces`. (A phone shows its list of spaces instead.)
struct HomeSpace: View {
    @Environment(AppModel.self) private var model
    let filter: StreamFilter

    var body: some View {
        let home = model.homeSpace
        Color.clear
            .pageBackground()
            .task(id: home) { if let home { model.page = .journal(filter.with { $0.vaultId = home }) } }
    }
}

/// The sidebar, as the web app's: New note, Search, the pages, tag groups with their tags, other tags, vaults, and
/// the account at the foot.
struct Sidebar: View {
    @Environment(AppModel.self) private var model
    var onPick: () -> Void = {}
    /// On a phone, as the web's Tags and spaces sheet: only the pages, groups, tags and spaces (New note, Search, the
    /// settings and the account are the list of spaces' Account tab).
    var phone = false
    /// The phone's first page, its list of spaces, as the web's `SpacesHome`: no Done, and a swipe across the list of
    /// spaces moves between its folders.
    var home = false

    private func go(_ page: Page) {
        model.page = page
        onPick()
    }

    /// Sections folded on this device, by ID, as the web keeps them.
    @AppStorage("sidebarFolded") private var foldedIds = ""
    @AppStorage("sidebarTab") private var savedTab = ""
    @State private var showFolders = false

    /// The tab picked last, as the web's `shownTab`: Account is the phone's list of spaces' only, as a computer has the
    /// account at the sidebar's foot, so there it shows Spaces.
    private var activeTab: String {
        if savedTab == "vaults" || savedTab == "views" || savedTab == "tags" || (savedTab == "account" && home) { return savedTab }
        return model.shownVaults.count > 1 || savedTab == "account" ? "vaults" : "views"
    }

    private func folded(_ id: String) -> Bool { foldedIds.split(separator: ",").contains(Substring(id)) }

    /// A section's name, pressed to fold it, as the web's: folded, it keeps only the choice in use in sight.
    private func foldHeader(_ id: String, _ title: String) -> some View {
        Button {
            var ids = Set(foldedIds.split(separator: ",").map(String.init))
            if ids.contains(id) { ids.remove(id) } else { ids.insert(id) }
            foldedIds = ids.sorted().joined(separator: ",")
        } label: {
            HStack(spacing: 4) {
                Text(title)
                Image(systemName: folded(id) ? "chevron.right" : "chevron.down").font(.system(size: 9, weight: .semibold))
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title), \(folded(id) ? "folded" : "open")")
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
                        .font(.system(size: 11, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(Theme.onAccent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Theme.accent))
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
        row(d.title, quiet ? "" : d.icon, quiet: quiet, selected: model.page == d.page, count: count) { go(d.page) }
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
                TabView(selection: Binding(get: { model.pickedFolder.id }, set: { id in withAnimation { model.pickedFolderId = id } })) {
                    ForEach(model.folderTabs) { f in
                        List { spacesSection(f.id) }.tag(f.id)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
                // The lists' own ground, under the tabs too.
                .background(Color(uiColor: .systemGroupedBackground))
                #endif
            } else {
                List {
                    if tab == "views" {
                        Section {
                            ForEach(Page.destinations.filter(\.listed), id: \.key) { d in
                                row(d, count: d.page == .trash ? index.trash.count : d.key == "archive" ? archived : 0)
                            }
                        }
                    } else if tab == "tags" {
                        ForEach(index.tagGroups.groups) { group in
                            let id = "group:\(group.id)"
                            Section {
                                ForEach(group.members.filter { !folded(id) || model.page.filter?.tagId == $0.id }) { tag in tagRow(tag) }
                            } header: { foldHeader(id, group.title) }
                        }
                        // As the web's: pinned tags outside a group, and the one the journal is narrowed to.
                        Section {
                            let filtered = model.page.filter?.tagId
                            let pinned = index.pinnedTags.filter { index.tagGroups.groupOf[$0.id] == nil }
                            let shown = pinned.contains { $0.id == filtered } || filtered.map { index.tagGroups.groupOf[$0] != nil } == true ? pinned : pinned + index.tags.filter { $0.id == filtered }
                            ForEach(shown.filter { !folded("tags") || $0.id == filtered }) { tag in tagRow(tag) }
                            if !folded("tags") || model.page == .tags { row(Page.destination("tags"), quiet: true) }
                        } header: { foldHeader("tags", "Tags") }
                    } else {
                        spacesSection(model.pickedFolder.id)
                    }
                }
            }
        }
        .sheet(isPresented: $showFolders) { ChatFoldersSheet() }
        .listStyle(.sidebar)
        .navigationTitle(home ? Self.tabLabel(tab) : phone ? "Tags and spaces" : "Notes")
        #if os(iOS)
        .navigationBarTitleDisplayMode(phone ? .inline : .automatic)
        #endif
        .toolbar {
            if phone && !home { ToolbarItem(placement: .confirmationAction) { Button("Done", action: onPick) } }
        }
        // The folder tabs stay pinned above the list of spaces as it scrolls, so another folder is a press away.
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 0) {
                if !phone { newNoteAndSearch }
                if tab == "vaults" && model.shownVaults.count > 1 { folderTabs }
            }
            .background(.bar)
        }
        .safeAreaInset(edge: .bottom) {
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
                                .font(.system(size: 15))
                                .foregroundStyle(model.page == .settings ? Theme.accent : Theme.muted)
                                .frame(width: 32, height: 32)
                                .background(RoundedRectangle(cornerRadius: 8).fill(model.page == .settings ? Theme.accentSoft : .clear))
                        }
                        .buttonStyle(.plain)
                        .help("Backup & settings")
                        .accessibilityLabel("Backup & settings")
                        .padding(.trailing, 8)
                    }
                }
            }
            .background(.bar)
        }
    }

    /// The spaces in a folder, newest activity first with the pinned ones on top, and Manage spaces.
    @ViewBuilder
    private func spacesSection(_ folderId: String) -> some View {
        Section {
            let previews = model.vaultPreviews()
            let sortedVaults = model.shownVaults.sorted { a, b in
                let pa = a.pinned_at ?? 0
                let pb = b.pinned_at ?? 0
                if (pa > 0) != (pb > 0) { return pa > 0 }
                if pa > 0 && pb > 0 && pa != pb { return pa > pb }
                let ta = previews[a.id]?.lastAt ?? 0
                let tb = previews[b.id]?.lastAt ?? 0
                if ta != tb { return ta > tb }
                return false
            }
            // The folder picked also keeps the views across spaces to its spaces (`AppModel.scoped`).
            let filteredVaults = FolderTab.spaces(in: folderId, sortedVaults, model.chatFolders)
            ForEach(filteredVaults) { vault in
                let selected = model.page.filter?.vaultId == vault.id
                // Opens the space as it is, in the order the journal has: no stream mixes every space, so picking it
                // again leaves it open.
                chatVaultRow(vault, preview: previews[vault.id], selected: selected) {
                    go(.journal(StreamFilter(sort: model.page.filter?.sort ?? .written, vaultId: vault.id)))
                }
            }
            if filteredVaults.isEmpty {
                Text("No spaces in this folder.").font(.caption).foregroundStyle(Theme.muted)
            }
            row(Page.destination("vaults"), quiet: true)
        }
    }

    /// A tab's name, as the phone's list of spaces is titled by the tab shown.
    static func tabLabel(_ tab: String) -> String {
        switch tab {
        case "views": "Views"
        case "tags": "Tags"
        case "account": "Account"
        default: "Spaces"
        }
    }

    private func sidebarTabs(tab: String, totalUnread: Int) -> some View {
        HStack(spacing: 4) {
            sidebarTabButton("vaults", "Spaces", "square.stack.3d.up", selected: tab == "vaults", badge: totalUnread, dot: tab != "vaults" && totalUnread == 0 && model.page.filter?.vaultId != nil)
            sidebarTabButton("views", "Views", "doc.text", selected: tab == "views", badge: 0, dot: false)
            sidebarTabButton("tags", "Tags", "tag", selected: tab == "tags", badge: 0, dot: tab != "tags" && model.page.filter?.tagId != nil)
            // The phone's list of spaces' fourth tab, the account and its settings, with the account's photo for its icon.
            if home { sidebarTabButton("account", "Account", "person.crop.circle", selected: tab == "account", badge: 0, dot: false) }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
    }

    /// New note and Search, at the top of a computer's sidebar.
    private var newNoteAndSearch: some View {
        VStack(spacing: 6) {
            Button {
                model.newNote()
                onPick()
            } label: {
                Text("New note").frame(maxWidth: .infinity).padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            Button {
                model.showPalette = true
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

    /// All, Shared, Personal and the account's own folders, and + to manage them.
    private var folderTabs: some View {
        let picked = model.pickedFolder.id
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                ForEach(model.folderTabs) { f in folderPill(f.id, f.label, active: picked == f.id) }
                Button { showFolders = true } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(Capsule().stroke(Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .help("Manage folders")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
    }

    private func sidebarTabButton(_ id: String, _ label: String, _ icon: String, selected: Bool, badge: Int, dot: Bool) -> some View {
        Button { savedTab = id } label: {
            VStack(spacing: 2) {
                ZStack(alignment: .topTrailing) {
                    if id == "account", let account = model.account {
                        Avatar(account: account, size: 20).clipShape(Circle()).frame(width: 22, height: 20)
                    } else {
                        Image(systemName: icon)
                            .font(.system(size: 15))
                            .frame(width: 22, height: 20)
                    }
                    if badge > 0 {
                        Text(badge > 99 ? "99+" : "\(badge)")
                            .font(.system(size: 9.5, weight: .bold))
                            .monospacedDigit()
                            .foregroundStyle(Theme.onAccent)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Theme.accent))
                            .offset(x: 9, y: -4)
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
            .padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: 8).fill(selected ? Theme.accentSoft : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func folderPill(_ id: String, _ label: String, active: Bool) -> some View {
        Button { model.pickedFolderId = id } label: {
            Text(label)
                .font(.system(size: 11, weight: active ? .semibold : .medium))
                .foregroundStyle(active ? Theme.onAccent : Theme.muted)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Capsule().fill(active ? Theme.accent : Theme.surface))
                .overlay(Capsule().stroke(active ? Color.clear : Theme.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private func chatVaultRow(_ vault: Vault, preview: AppModel.VaultPreview?, selected: Bool, go action: @escaping () -> Void) -> some View {
        let shared = (vault.members ?? 1) > 1
        let icon = model.lockedVaults.contains(vault.id) ? "lock" : shared ? "bubble.left.and.bubble.right" : vault.isQuickNotes(of: model.accountId) ? "note.text" : "tray"
        let badge = model.unreadCount(for: vault)
        let muted = shared && (vault.notify?.isMuted() ?? false)
        let pinned = (vault.pinned_at ?? 0) > 0
        let togglePin = {
            let next: Int64? = pinned ? nil : Int64(Date().timeIntervalSince1970 * 1000)
            Task {
                _ = try? await VaultEncryption(model: model).save(vault, VaultChanges(pinned_at: .some(next)))
            }
        }
        return Button(action: action) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 14))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 18)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 4) {
                        Text(vault.name)
                            .font(.system(size: 13.5, weight: badge > 0 ? .semibold : .regular))
                            .foregroundStyle(Theme.text)
                            .lineLimit(1)
                        if muted {
                            Image(systemName: "bell.slash")
                                .font(.system(size: 10))
                                .foregroundStyle(Theme.muted)
                        }
                        Spacer(minLength: 4)
                        if let t = preview?.timeLabel, !t.isEmpty {
                            Text(t)
                                .font(.system(size: 10.5))
                                .foregroundStyle(Theme.muted)
                                .monospacedDigit()
                        }
                    }
                    HStack(spacing: 6) {
                        Text(preview?.preview ?? "")
                            .font(.system(size: 11.5))
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if pinned {
                            Image(systemName: "pin.fill")
                                .font(.system(size: 10))
                                .foregroundStyle(Theme.accent)
                        }
                        if badge > 0 {
                            Text("\(badge)")
                                .font(.system(size: 10.5, weight: .bold))
                                .monospacedDigit()
                                .foregroundStyle(Theme.onAccent)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Capsule().fill(Theme.accent))
                        }
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button(action: togglePin) {
                Label(pinned ? "Unpin space" : "Pin space", systemImage: pinned ? "pin.slash" : "pin")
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

    private func tagRow(_ tag: Card) -> some View {
        // Every entry it's on, archived and templates too, as the web counts.
        let count = model.index.backlinks[tag.id]?.filter { $0.kind == .tag }.count ?? 0
        return row(tag.displayTitle, "tag", tint: tag.color.map(Theme.tint), selected: model.page.filter?.tagId == tag.id, count: count) { go(.journal(StreamFilter(tagId: tag.id))) }
    }
}

/// Sheet for creating, editing, and deleting custom chat folders (synced across all devices).
struct ChatFoldersSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    @State private var editingId: String?
    @State private var name = ""
    @State private var picked: Set<String> = []

    var body: some View {
        NavigationStack {
            Form {
                if !model.chatFolders.isEmpty {
                    Section("Your folders") {
                        ForEach(model.chatFolders) { f in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(f.name)
                                    Text("\(f.vaultIds.count) \(f.vaultIds.count == 1 ? "space" : "spaces")")
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                }
                                Spacer()
                                Button("Edit") {
                                    editingId = f.id
                                    name = f.name
                                    picked = Set(f.vaultIds)
                                }
                                .buttonStyle(.borderless)
                                Button("Delete", role: .destructive) {
                                    let next = model.chatFolders.filter { $0.id != f.id }
                                    model.saveChatFolders(next)
                                    if editingId == f.id { resetForm() }
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                    }
                }
                Section(editingId == nil ? "New folder" : "Edit folder") {
                    TextField("Folder name (e.g. Work, Family)…", text: $name)
                    ForEach(model.shownVaults) { v in
                        Toggle(isOn: Binding(
                            get: { picked.contains(v.id) },
                            set: { on in if on { picked.insert(v.id) } else { picked.remove(v.id) } }
                        )) {
                            Text(v.name + ((v.members ?? 1) > 1 ? " (\(v.members!) members)" : ""))
                        }
                    }
                    HStack {
                        Button(editingId == nil ? "Add folder" : "Save folder") { submit() }
                            .buttonStyle(.borderedProminent)
                            .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || picked.isEmpty)
                        if editingId != nil {
                            Button("Cancel") { resetForm() }.buttonStyle(.bordered)
                        }
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Folders")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        #if os(macOS)
        .frame(minWidth: 420, minHeight: 400)
        #endif
    }

    private func resetForm() {
        editingId = nil
        name = ""
        picked = []
    }

    private func submit() {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(40))
        guard !clean.isEmpty, !picked.isEmpty else { return }
        let ids = Array(picked)
        if let editingId {
            let next = model.chatFolders.map { $0.id == editingId ? ChatFolder(id: $0.id, name: clean, vaultIds: ids) : $0 }
            model.saveChatFolders(next)
            model.say("Updated “\(clean)”")
        } else {
            let id = "f-\(UUID().uuidString.prefix(8).lowercased())"
            model.saveChatFolders(model.chatFolders + [ChatFolder(id: id, name: clean, vaultIds: ids)])
            model.say("Created folder “\(clean)”")
        }
        resetForm()
    }
}

/// The account at the foot of the sidebar: who's signed in, with Settings and signing out behind it.
struct AccountBadge: View {
    @Environment(AppModel.self) private var model
    var onPick: () -> Void = {}

    var body: some View {
        if let account = model.account {
            Menu {
                // Every account signed in on this device, to switch to, and another to add.
                ForEach(model.accounts) { other in
                    Button { model.switchTo(other) } label: {
                        Label("\(other.name) (\(other.email))", systemImage: other.id == account.id ? "checkmark.circle.fill" : "person.circle")
                    }
                }
                Button("Add another account") { model.addingAccount = true }
                Divider()
                Button("Backup & settings") {
                    model.page = .settings
                    onPick()
                }
                if !model.openVaults.isEmpty { Button("Lock private spaces", action: model.lockAll) }
                Divider()
                Button("Sign out", role: .destructive, action: model.signOut)
            } label: {
                HStack(spacing: 10) {
                    Avatar(account: account, size: 30)
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(spacing: 6) {
                            Text(account.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                            if account.email.lowercased().hasSuffix(".test") { DemoTag() }
                        }
                        Text(account.email).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                    }
                    Spacer(minLength: 0)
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

/// Marks the demo account, as the web's DEMO tag.
struct DemoTag: View {
    var body: some View {
        Text("DEMO").font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.alert)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(Capsule().fill(Theme.alert.opacity(0.18)))
            .help("The demo account on your local server")
    }
}

/// An account's Google photo, or its first letter.
struct Avatar: View {
    let account: Account
    var size: CGFloat = 28

    var body: some View {
        AsyncImage(url: account.picture.flatMap(URL.init(string:))) { image in
            image.resizable().scaledToFill()
        } placeholder: {
            Text(String(account.name.prefix(1)).uppercased())
                .font(.system(size: size * 0.45, weight: .semibold))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(red: 0.93, green: 0.55, blue: 0.45))
                .foregroundStyle(.white)
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

/// A short message at the foot of the window, with Undo when it can be taken back.
struct ToastView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let toast = model.toast {
            HStack(spacing: 14) {
                Text(toast.message)
                if let id = toast.open {
                    Button("Open") {
                        model.toast = nil
                        model.openEntry = id
                    }
                    .fontWeight(.semibold)
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.accent)
                }
                if toast.undo {
                    Button("Undo") {
                        model.toast = nil
                        model.undo()
                    }
                    .fontWeight(.semibold)
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.accent)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(Capsule().fill(Theme.raised).shadow(color: .black.opacity(0.18), radius: 14, y: 6))
            .padding(.bottom, 90)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .task(id: toast.id) {
                try? await Task.sleep(for: .seconds(5))
                if model.toast?.id == toast.id { model.toast = nil }
            }
        }
    }
}

struct SyncBadge: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let sync = model.sync {
            Button {
                Task { await sync.sync() }
            } label: {
                let (label, icon): (String, String) =
                    switch sync.state {
                    case .offline: ("Offline", "icloud.slash")
                    case .signedOut: ("Sign in to sync", "exclamationmark.icloud")
                    case .error: ("Not synced", "exclamationmark.icloud")
                    case .syncing, .idle: sync.pending > 0 ? ("Syncing…", "arrow.triangle.2.circlepath.icloud") : ("Synced", "checkmark.icloud")
                    }
                Label(label, systemImage: icon).font(.caption).foregroundStyle(Theme.muted)
                    #if os(macOS)
                    // Named on a computer, as the web's title bar; an icon alone on a phone.
                    .labelStyle(.titleAndIcon)
                    #endif
            }
            .buttonStyle(.plain)
            .help(sync.summary)
        }
    }
}
