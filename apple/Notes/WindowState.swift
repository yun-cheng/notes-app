import Foundation
import NotesKit
import Observation
import SwiftUI

/// An entry being replied to in the composer, optionally quoting a highlighted passage from it.
struct ReplyTarget: Equatable {
    let card: Card
    let quote: String?
}

/// Launch payload passed to `WindowGroup(for: WindowRequest.self)` when opening a new Mac window
/// from File → New Window (`Cmd+Shift+N`), sidebar context menu, or "Move Tab to New Window".
struct WindowRequest: Codable, Hashable, Sendable {
    var id: UUID
    var page: Page?
    var isPrimary: Bool

    init(id: UUID = UUID(), page: Page? = nil, isPrimary: Bool = false) {
        self.id = id
        self.page = page
        self.isPrimary = isPrimary
    }
}

/// Per-window navigation, tab strip, and modal/overlay state. Shared data (`repo`, `sync`, `cards`, `index`,
/// `vaults`, `openVaults`, `people`, `telegram`) stays on `AppModel`, so every window and tab stays live in sync.
@MainActor
@Observable
final class WindowState: Identifiable {
    let id = UUID()
    /// Primary window persists and restores its open tab strip per account; secondary windows start fresh.
    let persistsTabs: Bool
    /// Explicit initial page requested when this window was opened (e.g. "Open in New Window" / "Move Tab to New Window").
    private let requestedPage: Page?
    @ObservationIgnored private var initializedAccountId: String?
    @ObservationIgnored private weak var boundModel: AppModel?

    private(set) var tabStrip: TabStrip<Page>

    var tabs: [WindowTab<Page>] { tabStrip.tabs }
    var activeTabId: UUID { tabStrip.activeId }
    var closedTabs: [Page] { tabStrip.closed }
    var canReopenClosedTab: Bool { !tabStrip.closed.isEmpty }

    var page: Page {
        get { tabStrip.activeValue }
        set {
            let old = tabStrip.activeValue
            guard old != newValue else { return }
            if old.spaceVaultId != newValue.spaceVaultId || old.place != newValue.place {
                replyingTo = nil
            }
            if old == .settings && newValue != .settings {
                settingsRoute = nil
            }
            if case .spaceSettings = old, newValue != old {
                spaceSettingsRoute = nil
            }
            tabStrip.navigate(to: newValue, place: \.place, isRoot: \.isList, space: \.spaceVaultId) { page in
                if case .journal(let filter) = page { filter.tagId != nil } else { false }
            }
            recordLastSpace(for: newValue)
            persistTabsIfNeeded()
            notifyFocusChange(from: old)
        }
    }

    var trail: [Page] { tabStrip.activeTrail }

    func back() {
        let old = tabStrip.activeValue
        if !tabStrip.goBack() {
            tabStrip.replaceActive(with: .journal(StreamFilter(sort: page.filter?.sort ?? .written)), clearingTrail: true)
        }
        let next = tabStrip.activeValue
        if old.spaceVaultId != next.spaceVaultId || old.place != next.place {
            replyingTo = nil
        }
        if old == .settings && next != .settings {
            settingsRoute = nil
        }
        if case .spaceSettings = old, next != old {
            spaceSettingsRoute = nil
        }
        recordLastSpace(for: next)
        persistTabsIfNeeded()
        notifyFocusChange(from: old)
    }

    private func notifyFocusChange(from oldPage: Page) {
        guard let model = boundModel else { return }
        if model.activeWindow == nil || model.activeWindow === self {
            model.handleFocusTransition(from: oldPage, to: tabStrip.activeValue)
        }
    }

    // MARK: - Per-window sidebar & folder scope

    var sidebarHidden: Bool = DisplayPrefs.shared.sidebarHidden {
        didSet {
            DisplayPrefs.shared.sidebarHidden = sidebarHidden
        }
    }

    /// The folder picked above the list of spaces, kept on the device for each account.
    var pickedFolderId: String = FolderTab.all {
        didSet {
            guard let account = initializedAccountId else { return }
            UserDefaults.standard.set(pickedFolderId, forKey: Self.folderKey(for: account))
        }
    }

    private static func folderKey(for accountId: String) -> String { AppBuild.kept("chatFolderTab:\(accountId)") }

    private func loadPickedFolder(accountId: String) {
        let defaults = UserDefaults.standard
        // Until 2026-12-29 there was one for all accounts, which the first one opened takes over.
        let old = defaults.string(forKey: "chatFolderTab")
        defaults.removeObject(forKey: "chatFolderTab")
        pickedFolderId = defaults.string(forKey: Self.folderKey(for: accountId)) ?? old ?? FolderTab.all
    }

    func pickedFolder(in model: AppModel) -> FolderTab {
        let tabs = model.folderTabs
        return tabs.first { $0.id == pickedFolderId } ?? tabs[0]
    }

    func folderScope(in model: AppModel) -> (folder: FolderTab, ids: Set<String>)? {
        let folder = pickedFolder(in: model)
        guard folder.id != FolderTab.all else { return nil }
        return (folder, Set(FolderTab.spaces(in: folder.id, model.shownVaults, model.chatFolders).map(\.id)))
    }

    func inFolder(_ card: Card, in model: AppModel) -> Bool {
        guard let ids = folderScope(in: model)?.ids else { return true }
        return ids.contains(card.vaultId) || (model.sharedInto[card.id]?.contains(where: ids.contains) ?? false)
    }

    /// The unlocked spaces whose recognized people Photos and the Map search: the space picked, else the folder's.
    func peopleVaultIds(for filter: StreamFilter, in model: AppModel) -> Set<String> {
        let readable = model.readableVaultIds
        if let vaultId = filter.vaultId { return readable.contains(vaultId) ? [vaultId] : [] }
        if let scope = folderScope(in: model) { return scope.ids.intersection(readable) }
        return readable
    }

    func scoped(_ filter: StreamFilter, in model: AppModel) -> StreamFilter {
        guard filter.vaultId == nil, !filter.feeds, let ids = folderScope(in: model)?.ids else { return filter }
        var copy = filter
        copy.vaultIds = ids
        return copy
    }

    // MARK: - Per-window overlays & interactions

    var openEntry: String? {
        didSet {
            if openEntry == nil {
                openEntryScrollToComments = false
            }
            if let oldValue, oldValue != openEntry {
                boundModel?.handleEntrySheetClosed(oldValue, nextEntryId: openEntry, on: page)
            }
        }
    }
    /// When opening a feed post via its comments button, scroll directly to the comments anchor.
    var openEntryScrollToComments = false
    /// Topic filter selected from inside `FeedPostDetailView`, consumed by `JournalView`.
    var pendingFeedTopic: String?
    /// Deferred `openEntry` ID queued while another modal (`.sheet` / `.fullScreenCover`) is dismissing on iOS.
    var pendingOpenEntry: String?
    var openStacks: Set<String> = []
    var panel: EntryPanel?
    var viewer: ViewerRequest?
    var preview: URL?
    var showPalette = false
    var paletteInitialQuery = ""
    var showShortcuts = false
    var openYourData = false
    var openFeedSettings = false
    var joinInviteToken: String?
    var joinFolderToken: String?
    var showJoinSheet = false
    var showNewSpace = false
    var callInviteToken: String?
    var pendingCapture: QuickCapturePayload?
    var settingsRoute: SettingsPage.Route?
    var spaceSettingsRoute: VaultDetail.SectionRoute?
    /// A pending request to focus the journal box; `JournalBox` takes it and sets it back to 0.
    var focusBox = 0
    var replyingTo: ReplyTarget?
    var clearSelectionTick = 0
    /// Test and preview only: entries for `JournalView` to show as picked, taken once and cleared, so the multi-select
    /// screenshot shows the real picking bar rather than a mock-up. The app itself never sets it.
    var previewSeedPicked: Set<String>?
    var jumpToEntry: (id: String, n: Int)?
    var pastedToBox: String?
    var pastePictureToBox = 0
    var turnPage: (id: String, by: Int, n: Int)?
    var lastSaved: String?
    var mapFocus: MapFocus?
    var pendingPhotosPersonId: String?
    var pendingPhotosQuery: String?

    init(initialPage: Page? = nil, persistsTabs: Bool = true) {
        self.persistsTabs = persistsTabs
        self.requestedPage = initialPage
        self.tabStrip = TabStrip(initial: initialPage ?? .journal(StreamFilter()))
    }

    // MARK: - Lifecycle & Account Sync

    func bind(to model: AppModel) {
        boundModel = model
    }

    func attach(to model: AppModel) {
        model.registerWindow(self)
    }

    func detach() {
        boundModel?.unregisterWindow(self)
        boundModel = nil
    }

    func syncAccount(model: AppModel) {
        let acctId = model.accountId
        guard !acctId.isEmpty else {
            initializedAccountId = nil
            clearOverlays()
            tabStrip.reset(to: .journal(StreamFilter()))
            return
        }
        guard model.loaded else { return }
        if initializedAccountId == acctId {
            #if os(macOS)
            // If we opened with an empty stream before vaults arrived, land on homeSpace once known.
            if tabStrip.tabs.count == 1, tabStrip.activeValue.isList, let home = model.homeSpace {
                tabStrip.replaceActive(with: .journal(StreamFilter(vaultId: home)), clearingTrail: true)
            }
            #endif
            return
        }
        // Keep cold-launch deep-link overlays (e.g. pendingCapture) on initial load; only clear when switching accounts.
        let switchingAccount = initializedAccountId != nil
        initializedAccountId = acctId
        loadPickedFolder(accountId: acctId)
        if switchingAccount {
            clearOverlays()
        }

        let fallback = defaultPage(for: model)
        if let requestedPage {
            let valid = isPageValid(requestedPage, in: model) ? requestedPage : fallback
            tabStrip.reset(to: valid)
        } else if persistsTabs, let launch = model.consumeLaunchPage() {
            tabStrip.reset(to: launch)
        } else if persistsTabs, let restored = loadPersistedTabs(accountId: acctId, model: model, fallback: fallback) {
            tabStrip = restored
        } else {
            tabStrip.reset(to: fallback)
        }
        persistTabsIfNeeded()
    }

    /// Opens an entry after an active modal (`CommandPalette` or `MediaViewer`) dismisses.
    /// On iOS, setting `openEntry` while another `.sheet` / `.fullScreenCover` is still dismissing can be dropped by UIKit.
    func openEntryAfterDismiss(_ id: String) {
        #if os(iOS)
        pendingOpenEntry = id
        #else
        openEntry = id
        #endif
    }

    /// Presents any entry queued via `openEntryAfterDismiss(_:)` once its triggering modal has finished dismissing.
    func flushPendingOpenEntry() {
        guard let id = pendingOpenEntry else { return }
        pendingOpenEntry = nil
        openEntry = id
    }

    private func clearOverlays() {
        openEntry = nil
        pendingOpenEntry = nil
        openStacks = []
        panel = nil
        viewer = nil
        preview = nil
        showPalette = false
        paletteInitialQuery = ""
        showShortcuts = false
        openYourData = false
        openFeedSettings = false
        settingsRoute = nil
        spaceSettingsRoute = nil
        joinInviteToken = nil
        joinFolderToken = nil
        showJoinSheet = false
        showNewSpace = false
        callInviteToken = nil
        replyingTo = nil
        previewSeedPicked = nil
        jumpToEntry = nil
        pastedToBox = nil
        turnPage = nil
        lastSaved = nil
        mapFocus = nil
        pendingPhotosPersonId = nil
        pendingPhotosQuery = nil
        pendingCapture = nil
        pendingFeedTopic = nil
    }

    private func defaultPage(for model: AppModel) -> Page {
        #if os(macOS)
        if let home = model.homeSpace {
            if let v = model.vault(home) {
                return Page.forSpace(v, locked: model.lockedVaults.contains(v.id))
            }
            return .journal(StreamFilter(vaultId: home))
        }
        #endif
        return .journal(StreamFilter())
    }

    private func clearTabTransientOverlays() {
        openEntry = nil
        pendingOpenEntry = nil
        viewer = nil
        panel = nil
        replyingTo = nil
    }

    // MARK: - Tab Operations

    @discardableResult
    func openTab(_ target: Page, activate: Bool = true) -> UUID {
        let oldPage = tabStrip.activeValue
        let id = tabStrip.openTab(target, activate: activate, afterActive: true)
        if activate {
            clearTabTransientOverlays()
            recordLastSpace(for: target)
        }
        persistTabsIfNeeded()
        if activate { notifyFocusChange(from: oldPage) }
        return id
    }

    @discardableResult
    func openNewTab(in model: AppModel) -> UUID {
        let target: Page
        if let qn = model.quickNotesVault {
            target = Page.forSpace(qn, locked: model.lockedVaults.contains(qn.id))
        } else {
            target = defaultPage(for: model)
        }
        return openTab(target, activate: true)
    }

    @discardableResult
    func duplicateTab(_ id: UUID) -> UUID? {
        let copy = tabStrip.duplicate(id)
        if copy != nil { clearTabTransientOverlays() }
        persistTabsIfNeeded()
        return copy
    }

    private func finishTabSwitch(from prevId: UUID, oldPage: Page) {
        let changed = tabStrip.activeId != prevId
        if changed { clearTabTransientOverlays() }
        recordLastSpace(for: tabStrip.activeValue)
        persistTabsIfNeeded()
        if changed { notifyFocusChange(from: oldPage) }
    }

    func selectTab(_ id: UUID) {
        let prev = tabStrip.activeId
        let oldPage = tabStrip.activeValue
        tabStrip.select(id)
        finishTabSwitch(from: prev, oldPage: oldPage)
    }

    func selectTabShortcut(_ number: Int) {
        let prev = tabStrip.activeId
        let oldPage = tabStrip.activeValue
        tabStrip.selectShortcut(number)
        finishTabSwitch(from: prev, oldPage: oldPage)
    }

    func selectRelativeTab(_ delta: Int) {
        let prev = tabStrip.activeId
        let oldPage = tabStrip.activeValue
        tabStrip.selectRelative(delta)
        finishTabSwitch(from: prev, oldPage: oldPage)
    }

    /// Closes `id`. Returns `false` if it was the only remaining tab in this window.
    @discardableResult
    func closeTab(_ id: UUID) -> Bool {
        let prev = tabStrip.activeId
        let oldPage = tabStrip.activeValue
        guard tabStrip.close(id) else { return false }
        finishTabSwitch(from: prev, oldPage: oldPage)
        return true
    }

    func closeOtherTabs(keeping id: UUID) {
        let prev = tabStrip.activeId
        let oldPage = tabStrip.activeValue
        tabStrip.closeOthers(keeping: id)
        finishTabSwitch(from: prev, oldPage: oldPage)
    }

    func closeTabsToRight(of id: UUID) {
        let prev = tabStrip.activeId
        let oldPage = tabStrip.activeValue
        tabStrip.closeRight(of: id)
        finishTabSwitch(from: prev, oldPage: oldPage)
    }

    @discardableResult
    func reopenClosedTab() -> UUID? {
        let prev = tabStrip.activeId
        let oldPage = tabStrip.activeValue
        let id = tabStrip.reopenClosed()
        if id != nil {
            finishTabSwitch(from: prev, oldPage: oldPage)
        }
        return id
    }

    func moveTab(_ id: UUID, to targetId: UUID) {
        tabStrip.move(id: id, to: targetId)
        persistTabsIfNeeded()
    }

    func pruneDeletedVault(_ vaultId: String) {
        tabStrip.prune(matching: { $0.referencesVault(vaultId) }, fallback: .vaults)
        persistTabsIfNeeded()
    }

    /// Clears transient overlays and closes hidden space tabs when one or more private spaces lock.
    func scrubLockedVaults(_ lockedIds: Set<String>, model: AppModel) {
        guard !lockedIds.isEmpty else { return }
        if let entryId = openEntry {
            let vid = model.index.byId[entryId]?.vaultId ?? model.index.lockedCards[entryId]
            if vid == nil || lockedIds.contains(vid!) { openEntry = nil }
        }
        if let pendingId = pendingOpenEntry {
            let vid = model.index.byId[pendingId]?.vaultId ?? model.index.lockedCards[pendingId]
            if vid == nil || lockedIds.contains(vid!) { pendingOpenEntry = nil }
        }
        if let reply = replyingTo, lockedIds.contains(reply.card.vaultId) { replyingTo = nil }
        viewer = nil
        preview = nil
        panel = nil
        let hiddenLocked = Set(model.vaults.filter { $0.hidden && lockedIds.contains($0.id) }.map(\.id))
        if !hiddenLocked.isEmpty {
            let fallback = defaultPage(for: model)
            tabStrip.prune(matching: { page in
                hiddenLocked.contains(where: { page.referencesVault($0) })
            }, fallback: fallback)
            persistTabsIfNeeded()
        }
    }

    // MARK: - Actions

    func newNote(in model: AppModel) {
        let locked = model.lockedVaults
        let targetVaultId: String? = {
            if let currentId = page.filter?.vaultId,
               let current = model.vault(currentId),
               isWriteOrImportTarget(current, lockedVaults: locked) {
                return currentId
            }
            if let qn = model.quickNotesVault, isWriteOrImportTarget(qn, lockedVaults: locked) {
                return qn.id
            }
            return model.vaults.first(where: { isWriteOrImportTarget($0, lockedVaults: locked) })?.id
                ?? model.quickNotesVault?.id
        }()
        page = .journal(StreamFilter(vaultId: targetVaultId))
        focusBox += 1
    }

    func toggleStack(_ id: String) {
        if openStacks.contains(id) { openStacks.remove(id) } else { openStacks.insert(id) }
    }

    func jump(to id: String) {
        jumpToEntry = (id, (jumpToEntry?.n ?? 0) + 1)
    }

    func startReply(to card: Card, quote: String? = nil) {
        replyingTo = ReplyTarget(card: card, quote: CardReply.normalizeQuote(quote))
        openEntry = nil
        focusBox += 1
    }

    // MARK: - Persistence

    private func recordLastSpace(for page: Page) {
        guard let model = boundModel, !model.accountId.isEmpty else { return }
        if case .journal(let f) = page, let id = f.vaultId, !f.across {
            if model.vault(id)?.hidden == true { return }
            UserDefaults.standard.set(id, forKey: AppBuild.kept("lastSpace:\(model.accountId)"))
        }
    }

    private static func storageKey(for accountId: String) -> String {
        AppBuild.kept("macTabs:\(accountId)")
    }

    private func persistTabsIfNeeded() {
        #if os(macOS)
        guard persistsTabs, let model = boundModel, !model.accountId.isEmpty else { return }
        let hiddenIds = Set(model.vaults.filter(\.hidden).map(\.id))
        var snapshot = PersistedTabStrip(from: tabStrip)
        if !hiddenIds.isEmpty {
            var kept: [Page] = []
            var adjustedActive = 0
            for (idx, page) in snapshot.values.enumerated() {
                let isHidden = hiddenIds.contains(where: { page.referencesVault($0) })
                if !isHidden {
                    if idx <= snapshot.activeIndex { adjustedActive = kept.count }
                    kept.append(page)
                }
            }
            if kept.isEmpty {
                UserDefaults.standard.removeObject(forKey: Self.storageKey(for: model.accountId))
                return
            }
            snapshot.values = kept
            snapshot.activeIndex = min(adjustedActive, kept.count - 1)
        }
        if let data = try? JSONEncoder().encode(snapshot) {
            UserDefaults.standard.set(data, forKey: Self.storageKey(for: model.accountId))
        }
        #endif
    }

    private func loadPersistedTabs(accountId: String, model: AppModel, fallback: Page) -> TabStrip<Page>? {
        #if os(macOS)
        guard let data = UserDefaults.standard.data(forKey: Self.storageKey(for: accountId)),
              let persisted = try? JSONDecoder().decode(PersistedTabStrip<Page>.self, from: data) else {
            return nil
        }
        var validValues: [Page] = []
        var adjustedActive = 0
        for (idx, value) in persisted.values.enumerated() where isPageValid(value, in: model) {
            if idx == persisted.activeIndex { adjustedActive = validValues.count }
            validValues.append(value)
        }
        guard !validValues.isEmpty else { return nil }
        return TabStrip(values: validValues, activeIndex: adjustedActive, fallback: fallback)
        #else
        return nil
        #endif
    }

    private func isPageValid(_ page: Page, in model: AppModel) -> Bool {
        if let vid = page.filter?.vaultId ?? page.spaceVaultId {
            guard let v = model.vault(vid) else { return false }
            if v.hidden && model.lockedVaults.contains(v.id) { return false }
        }
        return true
    }

    static func forgetSaved(accountId: String) {
        UserDefaults.standard.removeObject(forKey: storageKey(for: accountId))
        UserDefaults.standard.removeObject(forKey: folderKey(for: accountId))
    }
}

// MARK: - Focused Scene Value (for macOS Menu Bar Commands)

private struct FocusedWindowStateKey: FocusedValueKey {
    typealias Value = WindowState
}

extension FocusedValues {
    var windowState: WindowState? {
        get { self[FocusedWindowStateKey.self] }
        set { self[FocusedWindowStateKey.self] = newValue }
    }
}

// MARK: - Page Tab Metadata

extension Page {
    /// Vault ID when this page belongs to a specific space (not a cross-space view).
    var spaceVaultId: String? {
        switch self {
        case .journal(let f), .trash(let f), .history(let f),
             .calendar(let f), .timeline(let f), .map(let f),
             .photos(let f), .links(let f), .files(let f):
            return (!f.across) ? f.vaultId : nil
        case .spaceSettings(let id):
            return id
        case .tags, .reminders, .vaults, .settings:
            return nil
        }
    }

    /// Staging screens where a hidden or newly created private space may be unlocked before opening it.
    var isStagingForHiddenUnlock: Bool {
        switch self {
        case .vaults, .settings: return true
        case .journal(let f): return f.mixesSpaces
        default: return false
        }
    }

    func referencesVault(_ vaultId: String) -> Bool {
        switch self {
        case .journal(let f), .trash(let f), .history(let f),
             .calendar(let f), .timeline(let f), .map(let f),
             .photos(let f), .links(let f), .files(let f):
            return f.vaultId == vaultId
        case .spaceSettings(let id):
            return id == vaultId
        case .tags, .reminders, .vaults, .settings:
            return false
        }
    }

    struct TabMeta {
        let title: String
        let icon: String
        let unread: Int
    }

    @MainActor
    func tabMeta(in model: AppModel) -> TabMeta {
        func displayName(_ v: Vault) -> (name: String, locked: Bool, showLockIcon: Bool) {
            let locked = model.lockedVaults.contains(v.id)
            let d = v.resolveLockedDisplay(locked: locked)
            return (d.name, locked, d.showLockIcon)
        }
        switch self {
        case .journal(let f):
            if let vid = f.vaultId, !f.across, let v = model.vault(vid) {
                let meta = displayName(v)
                let baseIcon: String = {
                    if meta.locked && meta.showLockIcon { return "lock.fill" }
                    if f.archived && !meta.locked { return "archivebox" }
                    if !meta.locked && v.isFeedSpace { return "newspaper" }
                    if f.board != nil && !meta.locked { return "rectangle.split.3x1" }
                    if v.isQuickNotes(of: model.accountId) { return "note.text" }
                    if !meta.locked && v.isChatSpace { return "bubble.left.and.bubble.right" }
                    return "folder"
                }()
                let title = (f.archived && !meta.locked) ? "\(meta.name) · Archive" : meta.name
                return TabMeta(title: title, icon: baseIcon, unread: f.archived ? 0 : model.unreadCount(for: v))
            }
            if f.feeds { return TabMeta(title: "Feeds", icon: "newspaper", unread: 0) }
            if f.archived { return TabMeta(title: "Archive", icon: "archivebox", unread: 0) }
            if f.template { return TabMeta(title: "Templates", icon: "doc.on.doc", unread: 0) }
            if f.status == .today { return TabMeta(title: "Today", icon: "sun.max", unread: 0) }
            if f.status == .upcoming { return TabMeta(title: "Upcoming", icon: "calendar.badge.clock", unread: 0) }
            if let tid = f.tagId, let tag = model.card(tid) {
                return TabMeta(title: "#\(tag.displayTitle)", icon: "tag", unread: 0)
            }
            if let when = f.when { return TabMeta(title: when, icon: "calendar", unread: 0) }
            return TabMeta(title: "Journal", icon: "doc.text", unread: 0)
        case .trash(let f):
            if let vid = f.vaultId, !f.across, let v = model.vault(vid) {
                let meta = displayName(v)
                return TabMeta(title: meta.locked ? meta.name : "\(meta.name) · Trash", icon: meta.showLockIcon ? "lock.fill" : "trash", unread: 0)
            }
            return TabMeta(title: "Trash", icon: "trash", unread: 0)
        case .history(let f):
            if let vid = f.vaultId, !f.across, let v = model.vault(vid) {
                let meta = displayName(v)
                return TabMeta(title: meta.locked ? meta.name : "\(meta.name) · History", icon: meta.showLockIcon ? "lock.fill" : "clock.arrow.circlepath", unread: 0)
            }
            return TabMeta(title: "History", icon: "clock.arrow.circlepath", unread: 0)
        case .calendar(let f):
            if let vid = f.vaultId, !f.across, let v = model.vault(vid) {
                let meta = displayName(v)
                return TabMeta(title: meta.name, icon: meta.showLockIcon ? "lock.fill" : "calendar", unread: model.unreadCount(for: v))
            }
            return TabMeta(title: "Calendar", icon: "calendar", unread: 0)
        case .timeline(let f):
            if let vid = f.vaultId, !f.across, let v = model.vault(vid) {
                let meta = displayName(v)
                return TabMeta(title: meta.name, icon: meta.showLockIcon ? "lock.fill" : "align.horizontal.left", unread: model.unreadCount(for: v))
            }
            return TabMeta(title: "Timeline", icon: "align.horizontal.left", unread: 0)
        case .map(let f):
            if let vid = f.vaultId, !f.across, let v = model.vault(vid) {
                let meta = displayName(v)
                return TabMeta(title: meta.name, icon: meta.showLockIcon ? "lock.fill" : "map", unread: model.unreadCount(for: v))
            }
            return TabMeta(title: "Map", icon: "map", unread: 0)
        case .photos(let f):
            if let vid = f.vaultId, !f.across, let v = model.vault(vid) {
                let meta = displayName(v)
                return TabMeta(title: meta.name, icon: meta.showLockIcon ? "lock.fill" : "photo", unread: model.unreadCount(for: v))
            }
            return TabMeta(title: "Photos", icon: "photo", unread: 0)
        case .links(let f):
            if let vid = f.vaultId, !f.across, let v = model.vault(vid) {
                let meta = displayName(v)
                return TabMeta(title: meta.name, icon: meta.showLockIcon ? "lock.fill" : "link", unread: model.unreadCount(for: v))
            }
            return TabMeta(title: "Links", icon: "link", unread: 0)
        case .files(let f):
            if let vid = f.vaultId, !f.across, let v = model.vault(vid) {
                let meta = displayName(v)
                return TabMeta(title: meta.name, icon: meta.showLockIcon ? "lock.fill" : "doc", unread: model.unreadCount(for: v))
            }
            return TabMeta(title: "Files", icon: "doc", unread: 0)
        case .spaceSettings(let id):
            if let v = model.vault(id) {
                let meta = displayName(v)
                return TabMeta(title: meta.locked ? meta.name : "\(meta.name) · Settings", icon: meta.showLockIcon ? "lock.fill" : "slider.horizontal.3", unread: 0)
            }
            return TabMeta(title: "Space · Settings", icon: "slider.horizontal.3", unread: 0)
        case .tags:
            return TabMeta(title: "All tags", icon: "tag", unread: 0)
        case .reminders:
            return TabMeta(title: "Reminders", icon: "bell", unread: 0)
        case .vaults:
            return TabMeta(title: "Spaces and folders", icon: "square.stack.3d.up", unread: 0)
        case .settings:
            return TabMeta(title: "Settings", icon: "slider.horizontal.3", unread: 0)
        }
    }
}
