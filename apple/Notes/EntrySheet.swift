import NotesKit
import SwiftUI

#if os(macOS)
/// An open entry on a Mac, as the web's dialog: the page dimmed behind it, the entry in the middle, at most 660 points
/// wide and as tall as what's in it, closed by a click outside it or Esc.
struct EntryOverlay: View {
    @Environment(WindowState.self) private var window
    let id: String
    var initialTools: Bool = false
    /// The open entry takes the keys from the page under it, so Esc reaches it: before 2026-11-25 the journal kept them,
    /// and Esc never closed an entry opened with a double-click.
    @FocusState private var focused: Bool

    var body: some View {
        // Room kept outside the scrolling text for the header, the bottom bar and the formatting row. It's reserved even
        // while the formatting row is closed: the row's open state lives inside the sheet, and a fixed reserve keeps
        // the text from jumping when Aa toggles it.
        let sheetChromeHeight: CGFloat = 150
        GeometryReader { geo in
            ZStack {
                Rectangle()
                    .fill(Color.black.opacity(0.35))
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture { window.openEntry = nil }
                    .accessibilityLabel("Close")
                    .accessibilityAddTraits(.isButton)
                EntrySheet(id: id, maxScrollHeight: min(640, max(160, geo.size.height * 0.88 - sheetChromeHeight)), initialTools: initialTools)
                    .id(id)
                    .frame(width: min(660, geo.size.width - 32))
                    .frame(maxHeight: geo.size.height * 0.88)
                    .fixedSize(horizontal: false, vertical: true)
                    .background(Theme.surface)
                    .clipShape(RoundedRectangle(cornerRadius: 16))
                    .shadow(color: .black.opacity(0.3), radius: 24, y: 8)
                    .focusable()
                    .focusEffectDisabled()
                    .focused($focused)
                    .onKeyPress(.escape) {
                        window.openEntry = nil
                        return .handled
                    }
            }
            .frame(width: geo.size.width, height: geo.size.height)
            .onAppear { focused = true }
        }
    }
}
#endif

/// An entry opened to read or change, over the page it was opened from, as the web app's sheet at `/journal/:id`:
/// a todo's title and checkbox, the text, its pages, tags, due date and vaults, and its links.
/// Snapshot of an entry when opened in `EntrySheet`, used by Discard to restore both payload edits and vault moves.
struct EntryOriginalSnapshot: Equatable {
    let cardId: String
    let vaultId: String
    let payload: [String: JSONValue]

    func differs(from card: Card) -> Bool {
        card.id == cardId && (card.vaultId != vaultId || card.payload != payload)
    }
}

/// Mutable flush bridge allowing `EntrySheet` (Undo/Redo/Done/lock) to synchronously flush pending debounced `DocEditor` edits.
@MainActor
final class DocFlushBox {
    var flush: (() -> Void)?
}

struct EntrySheet: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    #if os(iOS)
    fileprivate static var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }
    #endif
    let id: String
    #if os(macOS)
    var maxScrollHeight: CGFloat = 640
    #endif
    @State private var page = 0
    /// Measured content height for macOS overlay sizing and iPhone sheet detents (unused on iPad).
    @State private var contentHeight: CGFloat = 240
    #if os(iOS)
    /// Measured heights of the top header and bottom bar so a phone's sheet detent fits the entry cleanly.
    @State private var headerHeight: CGFloat = 46
    @State private var barHeight: CGFloat = 48
    #endif
    @State private var title = ""
    /// The title as last taken from the card: the field differs from it only once something is typed there.
    @State private var opened = ""
    /// The formatting buttons, shown from the bar's Aa.
    @State private var tools = false
    @State private var formatTrigger: DocFormatTrigger?
    @State private var showHidden = false
    /// Whether the title field was explicitly revealed on a note from the header overflow menu.
    @State private var titled = false
    /// The entry as it was when opened, for Discard to put back.
    @State private var original: EntryOriginalSnapshot?
    /// Set when discarding or trashing so `.onDisappear` flushes from `DocEditor` or the title field don't write back.
    @State private var discarded = false
    /// Whether `DocEditor` currently has un-flushed edits within its debounce window.
    @State private var bodyDirty = false
    @State private var titleSaveTask: Task<Void, Never>?
    @State private var beforeLockToken: UUID?
    @State private var bodyFlushBox = DocFlushBox()

    #if os(macOS)
    init(id: String, maxScrollHeight: CGFloat = 640, initialTools: Bool = false) {
        self.id = id
        self.maxScrollHeight = maxScrollHeight
        self._tools = State(initialValue: initialTools)
    }
    #else
    init(id: String, initialTools: Bool = false) {
        self.id = id
        self._tools = State(initialValue: initialTools)
    }
    #endif

    var body: some View {
        Group {
            #if os(macOS)
            // Over the page in an overlay of its own, as the web's dialog (`EntryOverlay`), so no navigation stack.
            frame
            #else
            iosSheet(NavigationStack { frame })
            #endif
        }
        .onChange(of: page) { showHidden = false }
        .onChange(of: id) { oldId, newId in
            if let oldCard = model.card(oldId) {
                saveTitle(oldCard)
            }
            titleSaveTask?.cancel()
            titleSaveTask = nil
            page = 0
            showHidden = false
            discarded = false
            titled = false
            bodyDirty = false
            if let nextCard = model.card(newId) {
                title = nextCard.title
                opened = nextCard.title
                original = EntryOriginalSnapshot(cardId: nextCard.id, vaultId: nextCard.vaultId, payload: nextCard.payload)
            } else {
                title = ""
                opened = ""
                original = nil
            }
        }
    }

    #if os(iOS)
    @ViewBuilder
    private func iosSheet<V: View>(_ root: V) -> some View {
        if Self.isPad {
            // UIKit sheets override horizontalSizeClass to .compact on iPad, so branch on idiom.
            root.presentationSizing(.page)
        } else {
            // Fit content height, plus .large so iOS can auto-expand the sheet when the keyboard opens.
            root.presentationDetents([.height(min(max(contentHeight, 140) + headerHeight + barHeight + 12, 720)), .large])
        }
    }
    #endif

    @ViewBuilder
    private var frame: some View {
        if let card = model.card(id) {
            if card.viewOnce {
                ContentUnavailableView("View once", systemImage: "eye.slash", description: Text("View-once entries can only be opened once from the chat stream."))
                    #if os(macOS)
                    .frame(height: 240)
                    #endif
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { close() } } }
            } else {
                content(card)
            }
        } else if let vid = model.index.lockedCards[id], let lockedVault = model.vault(vid), !lockedVault.hidden {
            UnlockView(vault: lockedVault)
                #if os(macOS)
                .frame(height: 360)
                #endif
                .navigationTitle(lockedVault.resolveLockedDisplay(locked: true).name)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { close() } } }
        } else {
            ContentUnavailableView("Not here", systemImage: "questionmark.square.dashed", description: Text("This entry isn't available here."))
                #if os(macOS)
                .frame(height: 240)
                #endif
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { close() } } }
        }
    }

    /// Closes it, as a sheet on a phone or as the overlay on a Mac.
    private func close() {
        // On a Mac the entry is drawn over the window (`EntryOverlay`), not presented, so dismissing there would close
        // the window itself, as Esc in an open entry did until 2026-11-25; clearing the open entry is all it takes.
        #if os(iOS)
        dismiss()
        #endif
        window.openEntry = nil
    }

    @ViewBuilder
    private func content(_ card: Card) -> some View {
        let edit = model.canEdit(card)
        // Read here, in the body, so its panel opening shows: a binding's own closures aren't watched.
        let panel = window.panel
        // Its pages, and a blank one being added: kept only once something is written on it.
        let stored = [card.content] + card.morePages
        let pages = stored + Array(repeating: Doc.empty, count: max(0, page + 1 - stored.count))
        let isTodo = card.type == .todo
        let showTitle = isTodo || !card.title.trimmingCharacters(in: .whitespaces).isEmpty || titled || card.isStack
        VStack(spacing: 0) {
            EntrySheetHeader(
                card: card,
                edit: edit,
                showTitle: showTitle,
                titled: $titled,
                page: $page,
                storedCount: stored.count,
                removeCurrentPage: { removePage(card, stored: stored.count) },
                onDone: {
                    saveTitle(card)
                    close()
                },
                onArchive: {
                    saveTitle(card)
                    model.archive([card.id], !card.archived)
                    close()
                },
                onTrash: {
                    // The title is flushed first so Undo brings it back with the entry. The last <400ms of body typing
                    // is dropped on purpose: DocEditor's pending save would otherwise write onto a trashed card.
                    saveTitle(card)
                    model.trash([card.id])
                    discarded = true
                    close()
                }
            )
            #if os(iOS)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { next in
                guard !Self.isPad else { return }
                headerHeight = next
            }
            #endif
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if card.viewOnly || !model.canWrite(card) {
                        Label(card.viewOnly ? "View only. Turn it off in the entry's menu to change it." : "You can view this entry.", systemImage: "eye")
                            .font(.callout).foregroundStyle(Theme.muted)
                    }
                    if card.template { TemplateNote(card: card) }
                    if let feed = card.feed { FeedSourceHeaderView(feed: feed) }
                    if showTitle {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            if isTodo { TodoCheck(card: card).scaleEffect(1.25) }
                            TextField(isTodo ? "Todo" : card.isStack ? "Stack" : "Title", text: $title, axis: .vertical)
                                .font(.title3.weight(isTodo ? .regular : .semibold))
                                .textFieldStyle(.plain)
                                .disabled(!edit)
                                .onSubmit { saveTitle(card) }
                        }
                    }
                    DocEditor(
                        content: pages[page],
                        editable: edit,
                        titleOf: model.index.titleOf,
                        formatTrigger: formatTrigger,
                        showHidden: $showHidden,
                        placeholder: page > 0 ? "Page \(page + 1)" : isTodo ? "Details" : "Note",
                        card: card,
                        flushBox: bodyFlushBox,
                        onDirtyChange: { dirty in bodyDirty = dirty }
                    ) { doc in
                        savePage(card.id, page, doc)
                    }
                    .frame(minHeight: 80)
                    .id("\(card.id):\(page)")
                    // Its photos, voice messages and files are in the text, where they are (`DocEditor`); its links'
                    // previews under it, as the journal shows them.
                    if page == 0 { BubbleLinks(card: card, opened: true) }
                    SheetTags(card: card, edit: edit)
                    if let loc = card.location {
                        SheetLocationChip(card: card, loc: loc, canEdit: edit)
                    }
                    FlowLayout(spacing: 6) { Reactions(card: card, large: true) }
                    if card.isStack && page == 0 { StackList(stack: card) }
                    if card.feed?.isPttArticle == true && page == 0 {
                        PttSeriesView(card: card)
                        PttCommentsView(card: card)
                    }
                    CommentsSection(card: card)
                    Backlinks(card: card)
                }
                .padding(20)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { next in
                    #if os(iOS)
                    guard !Self.isPad else { return }
                    #endif
                    contentHeight = next
                }
            }
            #if os(macOS)
            .frame(height: min(max(contentHeight, 140), maxScrollHeight))
            #endif
            #if os(iOS)
            .scrollDismissesKeyboard(.interactively)
            #endif
            VStack(spacing: 0) {
                if edit && tools {
                    Divider()
                    DocFormatBar(showHidden: $showHidden) { action in
                        formatTrigger = DocFormatTrigger(action: action)
                    }
                }
                Divider()
                SheetBar(
                    card: card,
                    edit: edit,
                    tools: $tools,
                    original: original,
                    titleDirty: title != opened,
                    bodyDirty: bodyDirty,
                    onBeforeUndoRedo: {
                        saveTitle(card)
                        bodyFlushBox.flush?()
                    },
                    onDiscard: {
                        // Suppress `.onDisappear` flushes from both `DocEditor` and `saveTitle` before closing.
                        discarded = true
                        titleSaveTask?.cancel()
                        titleSaveTask = nil
                        bodyDirty = false
                        // Not needed for saving (`discarded` already blocks it): it shows the put-back title and hides
                        // Discard while the sheet animates away, instead of the typed title lingering on screen.
                        title = opened
                        close()
                    }
                )
            }
            #if os(iOS)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { next in
                guard !Self.isPad else { return }
                barHeight = next
            }
            #endif
        }
        .foregroundStyle(Theme.text)
        .pageBackground()
        #if os(iOS)
        .toolbar(.hidden, for: .navigationBar)
        #endif
        .onAppear {
            if original?.cardId != card.id {
                title = card.title
                opened = card.title
                original = EntryOriginalSnapshot(cardId: card.id, vaultId: card.vaultId, payload: card.payload)
                bodyDirty = false
            }
            if beforeLockToken == nil {
                beforeLockToken = model.registerBeforeLockFlush { [cardId = card.id] in
                    if let live = model.card(cardId) { saveTitle(live) }
                }
            }
        }
        // Renamed elsewhere while open: the field follows, unless something was typed in it.
        .onChange(of: card.title) { _, renamed in
            if title == opened { title = renamed }
            opened = renamed
        }
        .onChange(of: title) { _, _ in
            scheduleTitleSave(card)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { saveTitle(card) }
        }
        .onDisappear {
            if let token = beforeLockToken {
                model.unregisterBeforeLockFlush(token)
                beforeLockToken = nil
            }
            saveTitle(card)
        }
        #if os(macOS)
        .onExitCommand { close() }
        #endif
        #if os(iOS)
        .sheet(item: Binding(get: { panel }, set: { window.panel = $0 })) { panel in EntryPanelView(panel: panel) }
        #endif
    }

    private func removePage(_ card: Card, stored: Int) {
        let at = page
        page -= 1
        guard at < stored else { return }
        let id = card.id
        model.update(id) { c in
            var more = c.morePages
            if at - 1 < more.count { more.remove(at: at - 1) }
            c.morePages = more
        }
        model.say("Took out page \(at + 1)", undoable: true)
    }

    private func scheduleTitleSave(_ card: Card) {
        titleSaveTask?.cancel()
        guard !discarded, model.canEdit(card), title != opened else { return }
        let cardId = card.id
        titleSaveTask = Task {
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            if let live = model.card(cardId) { saveTitle(live) }
        }
    }

    private func saveTitle(_ card: Card) {
        titleSaveTask?.cancel()
        titleSaveTask = nil
        // Only what was typed here: a title it opened with mustn't undo a rename made elsewhere since.
        guard !discarded, model.canEdit(card), title != opened, title != card.title else { return }
        let t = title
        opened = t
        model.updateText(card.id, typed: true) { $0.title = t }
    }

    private func savePage(_ id: String, _ page: Int, _ doc: JSONValue) {
        guard !discarded else { return }
        model.updateText(id, typed: true) { card in
            if page == 0 {
                card.content = doc
            } else {
                var more = card.morePages
                while more.count < page { more.append(Doc.empty) }
                more[page - 1] = doc
                card.morePages = more
            }
        }
    }
}

/// What links here, as the web's: "Linked from (2)", each entry named with a line of its text, opening it.
struct Backlinks: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card
    @State private var open = true

    var body: some View {
        let links = (model.index.backlinks[card.id] ?? []).filter { $0.kind != .tag || card.type == .tag }
        if !links.isEmpty {
            DisclosureGroup(isExpanded: $open) {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(links.prefix(30), id: \.from.id) { link in
                        Button { window.openEntry = link.from.id } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(link.from.displayTitle).fontWeight(.semibold).foregroundStyle(Theme.text).lineLimit(1)
                                let preview = Doc.previewLines(link.from.content, hidden: .mask).joined(separator: " ")
                                if !preview.isEmpty { Text(preview).font(.footnote).foregroundStyle(Theme.muted).lineLimit(2) }
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 6)
            } label: {
                Text("\(card.type == .tag ? "Tagged" : "Linked from") (\(links.count))").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.muted)
            }
            .padding(.top, 4)
        }
    }
}

/// Over a template's text: that it is one, and a button that starts an entry from it.
struct TemplateNote: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "doc.on.doc").foregroundStyle(Theme.accent)
            Text("Template: entries started from it get a copy, its checklists unticked and {date} filled in.").font(.callout).foregroundStyle(Theme.muted)
            Spacer(minLength: 8)
            if !model.viewOnly { Button("Use it") { model.startFrom(card, window: window) }.prominentOnAccent() }
        }
    }
}

/// Quiet top header bar for an open entry: space pill and inline page switcher on the left,
/// overflow lifecycle menu and explicit Done button on the right.
private struct EntrySheetHeader: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card
    let edit: Bool
    let showTitle: Bool
    @Binding var titled: Bool
    @Binding var page: Int
    let storedCount: Int
    let removeCurrentPage: () -> Void
    /// Saves any pending title edits and closes the sheet (used by Done).
    let onDone: () -> Void
    /// Flushes any pending title edits before archiving/unarchiving and closing the sheet.
    let onArchive: () -> Void
    /// Flushes any pending title edits before moving it to the Trash and closing the sheet.
    let onTrash: () -> Void

    var body: some View {
        let spaceLabel = model.vaultNames(card).joined(separator: ", ")
        let behind = max(storedCount - 1, page)
        HStack(spacing: 8) {
            if !spaceLabel.isEmpty {
                spacePill(spaceLabel)
            }
            if behind > 0 {
                PageTabs(page: $page, count: behind + 1, canAdd: edit && page < storedCount)
            }
            Spacer(minLength: 8)
            EntryOverflowMenu(
                card: card,
                edit: edit,
                showTitle: showTitle,
                titled: $titled,
                page: $page,
                storedCount: storedCount,
                behind: behind,
                removeCurrentPage: removeCurrentPage,
                onArchive: onArchive,
                onTrash: onTrash
            )

            Button("Done", action: onDone)
                .buttonStyle(.plain)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.accent)
                .lineLimit(1)
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .frame(minHeight: 28)
                .contentShape(Rectangle())
                .fixedSize()
        }
        .padding(.horizontal, 14)
        #if os(iOS)
        // Clear the system sheet grabber pill on iPhone so it never overlaps the centered PageTabs control.
        .padding(.top, EntrySheet.isPad ? 10 : 20)
        .padding(.bottom, 8)
        #else
        .padding(.vertical, 8)
        #endif
        .background(Theme.surface)
    }

    /// The entry's spaces: a pill that opens the spaces panel for whoever may manage it, plain text for anyone else.
    @ViewBuilder
    private func spacePill(_ spaceLabel: String) -> some View {
        if model.canManage(card) {
            Button { window.panel = .vaults(card.id) } label: {
                HStack(spacing: 4) {
                    Text(spaceLabel)
                        .font(.footnote.weight(.medium))
                        .lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down")
                        .scaledFont(9.5, weight: .semibold)
                        .accessibilityHidden(true)
                }
                .foregroundStyle(Theme.muted)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .frame(minHeight: 28)
                .background(Capsule().fill(Theme.sunken.opacity(0.75)))
                .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .help("Spaces")
            .accessibilityLabel("Spaces: \(spaceLabel)")
        } else {
            Text(spaceLabel)
                .font(.footnote.weight(.medium))
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
                .padding(.horizontal, 2)
        }
    }
}

/// The open entry's "More options" menu, in three sections as the web's: changing the entry, copying and sharing it,
/// and its lifecycle (archive, trash) for whoever may manage it.
private struct EntryOverflowMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card
    let edit: Bool
    let showTitle: Bool
    @Binding var titled: Bool
    @Binding var page: Int
    let storedCount: Int
    /// How many pages follow the first, counting a blank one being added.
    let behind: Int
    let removeCurrentPage: () -> Void
    let onArchive: () -> Void
    let onTrash: () -> Void

    var body: some View {
        Menu {
            Section { editSection }
            Section { shareSection }
            if model.canManage(card) {
                Section { lifecycleSection }
            }
        } label: {
            Image(systemName: "ellipsis")
                .scaledFont(14, weight: .semibold)
                .foregroundStyle(Theme.muted)
                .frame(width: 30, height: 28)
                .background(Circle().fill(Theme.sunken.opacity(0.6)))
                .contentShape(Circle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("More options")
        .accessibilityLabel("More options")
    }

    @ViewBuilder
    private var editSection: some View {
        let isStack = card.isStack
        // Only from the second page on is there a page of its own to take out; the first is the entry itself.
        let onLaterPage = page > 0
        if edit && !isStack {
            Button {
                let id = card.id
                let to: CardType = card.type == .todo ? .note : .todo
                model.perform { try await $0.retype(id, to: to) }
            } label: {
                Label(card.type == .todo ? "Make it a note" : "Make it a todo", systemImage: card.type == .todo ? "doc.text" : "checkmark.circle")
            }
        }
        if edit && !showTitle {
            Button { titled = true } label: { Label("Add title", systemImage: "textformat") }
        }
        if edit && behind == 0 {
            Button { page = storedCount } label: { Label("Add a page", systemImage: "book.pages") }
        }
        if edit && onLaterPage {
            Button(action: removeCurrentPage) { Label("Take out page \(page + 1)", systemImage: "minus.rectangle") }
        }
        if edit {
            Button { window.panel = .place(card.id) } label: {
                Label(card.location == nil ? "Add location" : "Location", systemImage: "mappin.and.ellipse")
            }
        }
        if model.canPin(card) && !card.archived && !card.template {
            let pinning = card.pinnedAt == nil
            Button { model.pin([card], pinning) } label: {
                Label(pinning ? "Pin" : "Unpin", systemImage: pinning ? "pin" : "pin.slash")
            }
        }
        if model.canWrite(card) && !model.viewOnly {
            Button {
                let on = !card.viewOnly
                model.update(card.id) { $0.viewOnly = on }
            } label: {
                Label(card.viewOnly ? "Turn off view only" : "View only", systemImage: card.viewOnly ? "eye.slash" : "eye")
            }
        }
        if edit && !isStack && !card.template && model.isFeatureEnabled(FeatureFlags.templates) {
            Button { model.saveAsTemplate(card) } label: { Label("Save as template", systemImage: "doc.on.doc") }
        }
        if let stack = model.index.stackOf[card.id], edit {
            Button {
                let id = card.id
                model.update(stack) { $0.stack = ($0.stack ?? []).filter { $0 != id } }
            } label: { Label("Take out of the stack", systemImage: "square.stack") }
        }
    }

    @ViewBuilder
    private var shareSection: some View {
        Button { Clipboard.copyEntry(card, model: model) } label: { Label("Copy", systemImage: "square.on.square") }
        Button { model.copyEntryLink(card) } label: { Label("Copy link", systemImage: "link") }
        if !model.viewOnly && !card.deleted && !card.archived && !card.template && !card.isService {
            let hasRem = !model.entryReminders.remindersForCard(card.id).isEmpty
            Button { window.panel = .remind(card.id) } label: { Label(hasRem ? "Edit reminder" : "Remind", systemImage: "bell") }
        }
        if model.canManage(card) && EntryReminders.canScheduleExistingCard(card, vault: model.vault(card.vaultId), lockedVaults: model.lockedVaults, canManage: true, viewOnly: model.viewOnly) {
            Button { window.panel = .scheduleExisting(card.id) } label: { Label("Schedule for later", systemImage: "clock") }
        }
        Button { window.panel = .history(card.id) } label: { Label("Version history", systemImage: "clock.arrow.circlepath") }
        if model.canManage(card) {
            Button { window.panel = .share(card.id) } label: { Label("Share", systemImage: "square.and.arrow.up") }
        }
    }

    @ViewBuilder
    private var lifecycleSection: some View {
        Button(action: onArchive) {
            Label(card.archived ? "Unarchive" : "Archive", systemImage: "archivebox")
        }
        Button(role: .destructive, action: onTrash) {
            Label("Move to Trash", systemImage: "trash")
        }
    }
}

/// Compact inline page switcher (`1 2 3 +`) shown in the entry sheet header once a second page exists.
struct PageTabs: View {
    @Binding var page: Int
    let count: Int
    let canAdd: Bool

    var body: some View {
        HStack(spacing: 4) {
            ForEach(0..<count, id: \.self) { i in
                Button { withAnimation(.easeOut(duration: 0.2)) { page = i } } label: {
                    Text("\(i + 1)").font(.caption.weight(.semibold)).monospacedDigit()
                        .frame(minWidth: 24, minHeight: 24)
                        .background(Circle().fill(page == i ? Theme.accentSoft : .clear))
                        .overlay(Circle().stroke(page == i ? Theme.accent : Theme.line))
                        .foregroundStyle(page == i ? Theme.text : Theme.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Page \(i + 1)")
                .accessibilityAddTraits(page == i ? .isSelected : [])
            }
            if canAdd {
                Button { page = count } label: {
                    Image(systemName: "plus").font(.caption2.weight(.semibold))
                        .frame(width: 24, height: 24)
                        .overlay(Circle().stroke(Theme.line))
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.muted)
                .help("Add a page after the others")
                .accessibilityLabel("Add a page")
            }
        }
        .fixedSize()
    }
}

/// An entry's tags in its sheet, as the web's `TagChips` there: a grouped tag opens its group, to switch it in place
/// (or, in a group of any number, add or take off one), each one-choice group the entry has none from offers itself as
/// "+ Priority" to set one, and any other tag is only a label (tags are added and taken off from the bar's Tags).
struct SheetTags: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let edit: Bool

    var body: some View {
        let groups = model.index.tagGroups
        let tags = model.index.resolveTags(groups.order(card.tags))
        let unset = edit ? groups.groups.filter { $0.choosesOne && !$0.members.isEmpty && !$0.members.contains { card.tags.contains($0.id) } } : []
        if !tags.isEmpty || !unset.isEmpty {
            FlowLayout(spacing: 6) {
                ForEach(tags) { tag in
                    if edit, let group = groups.groupOf[tag.id] {
                        GroupChipMenu(card: card, group: group) { TagChip(tag: tag, large: true) }
                            .help("\(group.title): \(tag.displayTitle). Click to change")
                    } else {
                        TagChip(tag: tag, large: true)
                    }
                }
                ForEach(unset, id: \.id) { group in
                    GroupChipMenu(card: card, group: group) {
                        Text("+ \(group.title)").scaledFont(13).foregroundStyle(Theme.muted)
                            .padding(.horizontal, 10).frame(minHeight: 28)
                            .overlay(Capsule().strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [3, 3])))
                    }
                    .help("No \(group.title.lowercased())")
                }
            }
        }
    }
}

/// A group's tags in a menu, as the web's `GroupChip`: in a group of one choice, picking one swaps it in, and "No
/// priority" takes it off; in a group of any number, each is added or taken off.
struct GroupChipMenu<ChipLabel: View>: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let group: TagGroup
    @ViewBuilder let label: () -> ChipLabel

    var body: some View {
        Menu {
            Section(group.title) {
                ForEach(group.members) { m in
                    Button { pick(m.id) } label: {
                        if card.tags.contains(m.id) { Label(m.displayTitle, systemImage: "checkmark") } else { Text(m.displayTitle) }
                    }
                }
                if group.choosesOne { Button("No \(group.title.lowercased())") { pick(nil) } }
            }
        } label: {
            label()
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
    }

    private func pick(_ id: String?) {
        let inGroup = Set(group.members.map(\.id))
        let tags = card.tags
        let next: [String]
        if let id {
            next = group.choosesOne ? tags.filter { !inGroup.contains($0) } + [id] : tags.contains(id) ? tags.filter { $0 != id } : tags + [id]
        } else {
            next = tags.filter { !inGroup.contains($0) }
        }
        if next != tags { model.update(card.id) { $0.tags = next } }
    }
}

/// Single calm writing-focused bottom bar for an open entry: formatting, due date (for todos), tags, style,
/// and undo/redo on the left; last-edited timestamp and dirty-only Discard on the right.
struct SheetBar: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card
    let edit: Bool
    @Binding var tools: Bool
    let original: EntryOriginalSnapshot?
    let titleDirty: Bool
    let bodyDirty: Bool
    let onBeforeUndoRedo: () -> Void
    let onDiscard: () -> Void

    private var isDirty: Bool {
        titleDirty || bodyDirty || (original?.differs(from: card) ?? false)
    }

    var body: some View {
        HStack(spacing: 6) {
            if edit {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 2) {
                        Button { tools.toggle() } label: {
                            Text("Aa")
                                .scaledFont(14, weight: .semibold)
                                .foregroundStyle(tools ? Theme.accent : Theme.muted)
                                .frame(minWidth: 32, minHeight: 30)
                                .background(RoundedRectangle(cornerRadius: 7).fill(tools ? Theme.accentSoft : .clear))
                        }
                        .help("Formatting")
                        .accessibilityLabel("Formatting")
                        if card.type == .todo {
                            Button { window.panel = .due(card.id) } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "calendar")
                                    let text = DueLabel.text(card, today: model.today, short: true)
                                    Text(text.isEmpty ? "Due date" : text)
                                        .font(.footnote)
                                        .lineLimit(1)
                                        .foregroundStyle(card.isOverdue(today: model.today) ? Theme.alert : Theme.muted)
                                }
                                .padding(.horizontal, 6)
                                .padding(.vertical, 4)
                                .frame(minHeight: 30)
                                .contentShape(Rectangle())
                            }
                            .help("Due date, start date, time, repeat and waiting")
                        }
                        icon("tag", "Tags") { window.panel = .tags(card.id) }
                        StyleMenu(card: card)
                        icon("arrow.uturn.backward", "Undo") {
                            onBeforeUndoRedo()
                            model.undo()
                        }
                        icon("arrow.uturn.forward", "Redo") {
                            onBeforeUndoRedo()
                            model.redo()
                        }
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Spacer(minLength: 6)
            }
            Button { window.panel = .history(card.id) } label: {
                Text(Self.edited(card))
                    .font(.footnote)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                    .padding(.vertical, 4)
                    .frame(minHeight: 30)
            }
            .help("See every version")
            if edit && isDirty {
                Button("Discard") {
                    if let original, original.differs(from: card) {
                        let backPayload = original.payload
                        let backVaultId = original.vaultId
                        let targetVault = model.vault(backVaultId)
                        let canRestoreVault = backVaultId != card.vaultId
                            && targetVault?.canPost == true
                            && targetVault?.isWithheld != true
                            && !model.lockedVaults.contains(backVaultId)
                        let fromEnc = model.vault(card.vaultId)?.isEncrypted == true
                        let toEnc = targetVault?.isEncrypted == true
                        let cardId = card.id
                        model.perform { repo in
                            _ = try await repo.update(cardId) { c in
                                c.payload = backPayload
                                if canRestoreVault { c.vaultId = backVaultId }
                            }
                            if canRestoreVault && fromEnc != toEnc {
                                await model.refresh()
                                _ = try? await VaultEncryption(model: model).reseal(backVaultId, seal: toEnc)
                            }
                        }
                        model.say("Discarded changes", undoable: true)
                    } else {
                        model.say("Discarded changes")
                    }
                    onDiscard()
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Theme.alert)
                .help("Put back how it was when opened, and close")
                .padding(.leading, 6)
                .fixedSize()
            }
        }
        .buttonStyle(.plain)
        .foregroundStyle(Theme.muted)
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(Theme.surface)
    }

    private func icon(_ name: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: name).scaledFont(14)
                .frame(width: 32, height: 30)
                .contentShape(Rectangle())
        }
        .help(label)
        .accessibilityLabel(label)
    }

    /// "Edited 3:55 AM" today, "Edited Nov 18" before, as the web's.
    static func edited(_ card: Card) -> String {
        let at = Date(ms: card.updatedAt)
        return "Edited " + (Calendar.current.isDateInToday(at) ? at.formatted(date: .omitted, time: .shortened) : at.formatted(.dateTime.month(.abbreviated).day()))
    }
}

/// An entry's color and how its links and photos show, from a dot in its color, as the web's style menu.
struct StyleMenu: View {
    @Environment(AppModel.self) private var model
    let card: Card

    var body: some View {
        Menu {
            Section("Color") {
                Picker("Color", selection: Binding(get: { card.color.map { $0.rawValue } ?? "" }, set: { v in model.update(card.id) { $0.color = CardColor(rawValue: v) } })) {
                    Image(platform: Swatch.image(nil)).tag("")
                    ForEach(CardColor.allCases, id: \.self) { c in Image(platform: Swatch.image(c)).tag(c.rawValue) }
                }
                .pickerStyle(.palette)
            }
            Picker("Link previews", selection: Binding(get: { card.payload["preview"]?["links"]?.stringValue ?? "" }, set: { setPreview("links", $0) })) {
                Text("As set on this device").tag("")
                Text("Cards").tag("card")
                Text("One line").tag("compact")
                Text("Off").tag("off")
            }
            Picker("Photos", selection: Binding(get: { card.payload["preview"]?["photos"]?.stringValue ?? "" }, set: { setPreview("photos", $0) })) {
                Text("As set on this device").tag("")
                Text("Large").tag("large")
                Text("Thumbnails").tag("thumbs")
                Text("Off").tag("off")
            }
        } label: {
            Circle().fill(card.color.map(Theme.tint) ?? .clear)
                .overlay(Circle().stroke(card.color.map { Theme.tint($0) } ?? Theme.muted, lineWidth: 1.5))
                .frame(width: 17, height: 17)
                .frame(width: 32, height: 30)
        }
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Color and previews")
        .accessibilityLabel("Color and previews")
    }

    private func setPreview(_ key: String, _ value: String) {
        let id = card.id
        model.perform {
            try await $0.update(id) { c in
                var preview = c.payload["preview"]?.objectValue ?? [:]
                if value.isEmpty { preview.removeValue(forKey: key) } else { preview[key] = .string(value) }
                if preview.isEmpty { c.payload.removeValue(forKey: "preview") } else { c.payload["preview"] = .object(preview) }
            }
        }
    }
}

/// The panels an entry's menu opens: its tags, due date, vaults and sharing.
struct EntryPanelView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.dismiss) private var dismiss
    let panel: EntryPanel

    var body: some View {
        // Its own bar and buttons, as it's saved or not.
        if case .place(let id) = panel {
            PlacePicker(initial: model.card(id)?.location?.place) { place in
                model.update(id) { $0.location = place.map { CardLocation(lat: $0.lat, lng: $0.lng) } }
                model.say(place == nil ? "Location removed" : "Location saved", undoable: true)
            }
        } else if case .organizeSticker(let sticker) = panel {
            OrganizeStickerSheet(sticker: sticker)
        } else if case .remind(let id, let reminder) = panel {
            if !model.viewOnly, let card = model.card(id), !card.deleted, !model.lockedVaults.contains(card.vaultId) {
                let vault = model.vault(card.vaultId)
                let canRemindEveryone = EntryReminders.canRemindEveryone(vault)
                let isEncrypted = vault?.isEncrypted == true
                let list = model.entryReminders.remindersForCard(card.id)
                let active = list.first { $0.id == reminder } ?? list.first(where: { $0.userId == model.accountId && $0.scope == "me" }) ?? list.first
                let editable = active.flatMap { r in
                    EntryReminders.canEditReminder(r, accountId: model.accountId, vault: vault, viewOnly: model.viewOnly) ? r : nil
                }
                let cardLabel = card.displayTitle
                ReminderDialog(
                    title: editable != nil ? "Edit reminder" : "Remind me",
                    subtitle: cardLabel.isEmpty ? nil : cardLabel,
                    mode: "remind",
                    initialAt: editable?.remindAt,
                    initialScope: editable?.scope ?? "me",
                    canRemindEveryone: canRemindEveryone,
                    onDismiss: { dismiss() },
                    onPick: { pick in
                        if let editable, editable.scope == pick.scope || editable.userId == model.accountId {
                            _ = try await model.entryReminders.rescheduleReminder(id: editable.id, remindAt: pick.at, scope: pick.scope, model: model)
                        } else {
                            _ = try await model.entryReminders.setReminder(
                                cardId: card.id,
                                vaultId: card.vaultId,
                                remindAt: pick.at,
                                scope: pick.scope,
                                title: isEncrypted ? "" : cardLabel,
                                model: model
                            )
                        }
                        Reminders.saySet(
                            pick.scope == "everyone"
                                ? "Reminder set for everyone · \(EntryReminders.formatReminderTime(pick.at))"
                                : "Reminder set · \(EntryReminders.formatReminderTime(pick.at))",
                            model: model
                        )
                        dismiss()
                    },
                    onClear: editable.map { ed in
                        {
                            try await model.entryReminders.deleteReminder(id: ed.id, model: model)
                            model.say("Reminder cleared")
                            dismiss()
                        }
                    }
                )
            } else {
                Color.clear.task { dismiss() }
            }
        } else if case .scheduleExisting(let id) = panel {
            if let card = model.card(id),
               EntryReminders.canScheduleExistingCard(
                   card,
                   vault: model.vault(card.vaultId),
                   lockedVaults: model.lockedVaults,
                   canManage: model.canManage(card),
                   viewOnly: model.viewOnly
               ) {
                let vault = model.vault(card.vaultId)
                ReminderDialog(
                    title: "Schedule for later",
                    subtitle: card.displayTitle.isEmpty ? nil : card.displayTitle,
                    note: "Moves this entry out of the stream until the scheduled time.",
                    mode: "schedule",
                    canRemindEveryone: EntryReminders.canRemindEveryone(vault),
                    submitLabel: "Schedule",
                    onDismiss: { dismiss() },
                    onPick: { pick in
                        try await model.entryReminders.scheduleExistingEntry(
                            card,
                            sendAt: pick.at,
                            remind: pick.remind,
                            remindScope: pick.scope,
                            model: model,
                            window: window
                        )
                        if window.openEntry == card.id { window.openEntry = nil }
                        dismiss()
                    }
                )
            } else {
                Color.clear.task { dismiss() }
            }
        } else {
            framed
        }
    }

    #if os(macOS)
    private var panelTitle: String {
        switch panel {
        case .tags: "Tags"
        case .due: "Due date"
        case .vaults: "Spaces"
        case .share: "Share"
        case .history: "Version history"
        case .saveToSpace: "Save to Space"
        case .forward(let ids): ids.count > 1 ? "Forward \(ids.count) entries to" : "Forward to"
        case .place, .organizeSticker, .remind, .scheduleExisting: ""
        }
    }
    #endif

    @ViewBuilder
    private var panelBody: some View {
        switch panel {
        case .tags(let id): TagPicker(id: id)
        case .due(let id): DuePicker(id: id)
        case .vaults(let id): VaultPicker(id: id)
        case .share(let id): SharePanel(id: id)
        case .history(let id): EntryHistory(id: id)
        case .forward(let ids): ForwardPicker(ids: ids)
        case .saveToSpace(let id): SaveToSpacePicker(id: id)
        case .place, .organizeSticker, .remind, .scheduleExisting: EmptyView()
        }
    }

    @ViewBuilder
    private var framed: some View {
        #if os(macOS)
        VStack(spacing: 0) {
            HStack {
                Text(panelTitle).font(.headline).foregroundStyle(Theme.text)
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .scaledFont(12, weight: .semibold)
                        .foregroundStyle(Theme.muted)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Close")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(Theme.surface)
            Divider()
            panelBody
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            Divider()
            HStack {
                Spacer()
                Button("Done") { dismiss() }
                    .prominentOnAccent()
                    .controlSize(.regular)
                    .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(Theme.surface)
        }
        .background(Theme.bg)
        .frame(minWidth: 380, idealWidth: 420, minHeight: 340)
        #else
        let isDue: Bool = {
            if case .due = panel { return true }
            return false
        }()
        NavigationStack {
            panelBody
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents(isDue ? [.fraction(0.74), .large] : [.medium, .large])
        .presentationDragIndicator(.visible)
        #endif
    }
}

/// Picks an entry's tags: those offered in its vault, a group's tags by its rule, and a new one typed in.
struct TagPicker: View {
    @Environment(AppModel.self) private var model
    let id: String
    @State private var query = ""

    var body: some View {
        if let card = model.card(id) {
            let offered = tagsFor(model.index.tags, vaultId: card.vaultId, model.sharedInto)
            let groups = model.index.tagGroups
            let applied = model.index.resolveTags(groups.order(card.tags))
            let shown = offered.filter { query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) }
            List {
                Group {
                if !applied.isEmpty {
                    Section {
                        FlowLayout(spacing: 6) {
                            ForEach(applied) { tag in
                                Button {
                                    model.update(card.id) { $0.tags = $0.tags.filter { $0 != tag.id } }
                                } label: {
                                    HStack(spacing: 4) {
                                        Text(tag.displayTitle).font(.subheadline.weight(.medium))
                                        Image(systemName: "xmark").font(.caption2.weight(.semibold))
                                    }
                                    .foregroundStyle(Theme.accent)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(Capsule().fill(Theme.accentSoft))
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Remove \(tag.displayTitle)")
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
                Section {
                    TextField("Find or make a tag", text: $query)
                        #if os(macOS)
                        .textFieldStyle(.roundedBorder)
                        #endif
                        .onSubmit { make(card) }
                    if !query.trimmingCharacters(in: .whitespaces).isEmpty, tagNamed(query, in: offered, vaultId: card.vaultId, model.sharedInto) == nil, !groups.isGroupName(query) {
                        Button("Make “\(query.trimmingCharacters(in: .whitespaces))”") { make(card) }
                    }
                }
                ForEach(groups.groups) { group in
                    let members = group.members.filter { m in shown.contains { $0.id == m.id } }
                    if !members.isEmpty {
                        Section(group.title + (group.choosesOne ? " (one)" : "")) {
                            ForEach(members) { tag in row(tag, card) { tags in group.pick(tags, card.tags.contains(tag.id) && group.choosesOne ? nil : tag.id) } }
                        }
                    }
                }
                Section("Tags") {
                    ForEach(shown.filter { groups.groupOf[$0.id] == nil }) { tag in
                        row(tag, card) { tags in tags.contains(tag.id) ? tags.filter { $0 != tag.id } : tags + [tag.id] }
                    }
                }
                }
                .listRowBackground(Theme.surface)
            }
            .scrollContentBackground(.hidden)
            .background(Theme.bg.ignoresSafeArea())
            .tint(Theme.accent)
            .inlineNavigationTitle("Tags")
        }
    }

    private func row(_ tag: Card, _ card: Card, change: @escaping ([String]) -> [String]) -> some View {
        Button {
            let next = change(card.tags)
            model.update(card.id) { $0.tags = next }
        } label: {
            HStack {
                Text(tag.displayTitle)
                Spacer()
                if card.tags.contains(tag.id) { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func make(_ card: Card) {
        let name = query.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "#", with: "")
        guard !name.isEmpty else { return }
        if let existing = tagNamed(name, in: model.index.tags, vaultId: card.vaultId, model.sharedInto) {
            let id = card.id
            let groups = model.index.tagGroups
            model.update(id) { $0.tags = groups.with($0.tags, existing.id) }
        } else {
            let id = card.id
            let vault = card.vaultId
            model.perform { repo in
                let group = repo.action()
                let tag = try await repo.createTag(title: name, vaultId: vault, group: group)
                try await repo.update(id, group: group) { $0.tags = $0.tags + [tag.id] }
            }
        }
        query = ""
    }
}

/// A todo's due date, time, start, repeat and Waiting.
struct DuePicker: View {
    @Environment(AppModel.self) private var model
    let id: String

    var body: some View {
        if let card = model.card(id) {
            Form {
                Section {
                    Toggle("Due date", isOn: Binding(get: { card.due != nil }, set: { on in
                        set { c in
                            if on {
                                c.due = model.today
                            } else {
                                // Taking the date off takes the time and repeat with it.
                                c.due = nil
                                c.payload.removeValue(forKey: "dueTime")
                                c.payload.removeValue(forKey: "repeat")
                            }
                        }
                    }))
                    if let due = card.due {
                        DatePicker("Due", selection: Binding(get: { DateKey.date(due) ?? Date() }, set: { d in set { $0.due = DateKey.of(d) } }), displayedComponents: .date)
                        HStack(spacing: 6) {
                            ForEach([("Today", 0), ("Tomorrow", 1), ("Next week", 7)], id: \.0) { label, days in
                                Button(label) { set { $0.due = DateKey.adding(days, to: model.today) } }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .lineLimit(1)
                            }
                        }
                        Toggle("At a time", isOn: Binding(get: { card.dueTime != nil }, set: { on in set { $0.dueTime = on ? "09:00" : nil } }))
                        if let time = card.dueTime {
                            DatePicker("Time", selection: Binding(get: { Self.date(time) }, set: { d in set { $0.dueTime = TimeKey.of(d) } }), displayedComponents: .hourAndMinute)
                        }
                        Picker("Repeat", selection: Binding(get: { card.repeat }, set: { r in set { $0.repeat = r } })) {
                            Text("Never").tag(Repeat?.none)
                            ForEach(Repeat.choices, id: \.self) { Text($0.label).tag(Optional($0)) }
                            if let r = card.repeat, !Repeat.choices.contains(r) { Text(r.label).tag(Optional(r)) }
                        }
                        Toggle("Starts on a day", isOn: Binding(get: { card.start != nil }, set: { on in set { $0.start = on ? (card.due.map { min($0, model.today) } ?? model.today) : nil } }))
                        if let start = card.start {
                            DatePicker("Start", selection: Binding(get: { DateKey.date(start) ?? Date() }, set: { d in set { $0.start = DateKey.of(d) } }), in: ...(DateKey.date(due) ?? .distantFuture), displayedComponents: .date)
                        }
                    }
                }
                Section {
                    Toggle("Waiting on someone or something", isOn: Binding(get: { card.waiting }, set: { on in set { $0.waiting = on } }))
                }
            }
            .themedForm()
            .inlineNavigationTitle("Due date")
        }
    }

    static func date(_ time: String) -> Date {
        let p = time.split(separator: ":").compactMap { Int($0) }
        return Calendar.current.date(bySettingHour: p.first ?? 9, minute: p.last ?? 0, second: 0, of: Date()) ?? Date()
    }

    private func set(_ change: @escaping @Sendable (inout Card) -> Void) {
        model.update(id, change)
    }
}

/// Which vaults an entry is in: it lives in one, and can be shared into others.
struct VaultPicker: View {
    @Environment(AppModel.self) private var model
    let id: String

    var body: some View {
        if let card = model.card(id) {
            List {
                Group {
                Section("Lives in") {
                    ForEach(model.shownVaults.filter { $0.id == card.vaultId || isWriteOrImportTarget($0, lockedVaults: model.lockedVaults) }) { vault in
                        Button {
                            let id = card.id
                            let target = vault.id
                            let fromEnc = model.vault(card.vaultId)?.isEncrypted == true
                            let toEnc = vault.isEncrypted
                            model.perform {
                                try await $0.move(id, toVault: target)
                                if fromEnc != toEnc {
                                    await model.refresh()
                                    _ = try? await VaultEncryption(model: model).reseal(target, seal: toEnc)
                                }
                            }
                        } label: {
                            HStack {
                                let isLocked = model.lockedVaults.contains(vault.id)
                                Text(vault.resolveLockedDisplay(locked: isLocked).name)
                                Spacer()
                                if card.vaultId == vault.id { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(model.lockedVaults.contains(vault.id))
                    }
                }
                if let rawShared = model.sharedInto[card.id] {
                    let shared = rawShared.filter { vid in
                        guard let v = model.vault(vid) else { return true }
                        return !(v.hidden && model.lockedVaults.contains(vid))
                    }
                    if !shared.isEmpty {
                        Section("Also in") {
                            ForEach(shared, id: \.self) { vid in
                                let label = model.vault(vid).map { $0.resolveLockedDisplay(locked: model.lockedVaults.contains(vid)).name } ?? vid
                                Text(label)
                            }
                        }
                    }
                }
                }
                .listRowBackground(Theme.surface)
            }
            .scrollContentBackground(.hidden)
            .background(Theme.bg.ignoresSafeArea())
            .tint(Theme.accent)
            .navigationTitle("Spaces")
        }
    }
}

/// Where an open entry was written: pressed to change it where this account may, with a way to see it on the Map and
/// an × to take it off.
private struct SheetLocationChip: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card
    let loc: CardLocation
    let canEdit: Bool

    var body: some View {
        HStack(spacing: 8) {
            Button { if canEdit { window.panel = .place(card.id) } else { show() } } label: {
                HStack(spacing: 4) {
                    Image(systemName: "mappin.and.ellipse").scaledFont(12)
                    Text(PlaceNames.shared.name(loc)).scaledFont(13).lineLimit(1)
                }
            }
            .help(canEdit ? "Change where it was written" : "Show on map")
            if canEdit {
                Button(action: show) { Image(systemName: "map").scaledFont(12).foregroundStyle(Theme.muted) }
                    .help("Show on map")
                    .accessibilityLabel("Show on map")
                Button { model.update(card.id) { $0.location = nil } } label: {
                    Image(systemName: "xmark").scaledFont(10, weight: .semibold).foregroundStyle(Theme.muted)
                }
                .accessibilityLabel("Remove location")
            }
        }
        .buttonStyle(.plain)
        .foregroundStyle(Theme.text)
        .padding(.horizontal, 10).padding(.vertical, 4)
        .background(Capsule().fill(Theme.sunken))
    }

    private func show() { model.showOnMap(loc.place, cardId: card.id) }
}

/// Picks the space to forward entries to.
struct ForwardPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.dismiss) private var dismiss
    let ids: [String]

    var body: some View {
        let cards = Forwarding.forwardableCards(ids.compactMap { model.card($0) })
        SpaceChoices(
            spaces: Forwarding.destinations(vaults: model.vaults, locked: model.lockedVaults),
            hereId: cards.count == 1 ? cards[0].vaultId : nil
        ) { dest in
            guard !cards.isEmpty else { return }
            await model.forwardEntries(cards, to: dest, window: window)
            window.clearSelectionTick += 1
            dismiss()
        }
        .navigationTitle(cards.count > 1 ? "Forward \(cards.count) entries to" : "Forward to")
    }
}

/// Picks the space to keep a copy of a feed's post in.
struct SaveToSpacePicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let id: String

    var body: some View {
        let card = model.card(id)
        SpaceChoices(spaces: Forwarding.destinations(vaults: model.shownVaults, locked: model.lockedVaults).filter { $0.id != card?.vaultId }) { dest in
            guard let card else { return }
            await model.saveFeedCardToSpace(card, targetVaultId: dest.id)
            dismiss()
        }
        .navigationTitle("Save to Space")
    }
}

/// Spaces to pick one from: the latest pinned first, by folder where there are any, and by name when there are 8 or more.
private struct SpaceChoices: View {
    @Environment(AppModel.self) private var model
    let spaces: [Vault]
    var hereId: String?
    let pick: (Vault) async -> Void
    @State private var query = ""
    @State private var picked = FolderTab.all
    @State private var busy = false

    var body: some View {
        let tabs = SpacePicker.tabs(spaces, model.chatFolders)
        let folder = tabs.contains { $0.id == picked } ? picked : FolderTab.all
        let shown = SpacePicker.shown(spaces, in: folder, model.chatFolders, query: query)
        List {
            Group {
                if spaces.count >= 8 || tabs.count > 1 {
                    Section {
                        if spaces.count >= 8 {
                            TextField("Find a space…", text: $query)
                                #if os(macOS)
                                .textFieldStyle(.roundedBorder)
                                #endif
                        }
                        if tabs.count > 1 {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(tabs) { tab in
                                        PickableChip(label: "\(tab.label) \(tab.count)", on: tab.id == folder) { picked = tab.id }
                                    }
                                }
                                .padding(.vertical, 1)
                            }
                        }
                    }
                }
                Section {
                    ForEach(shown) { dest in
                        Button {
                            guard !busy else { return }
                            busy = true
                            Task {
                                await pick(dest)
                                busy = false
                            }
                        } label: { row(dest) }
                        .buttonStyle(.plain)
                        .disabled(busy)
                    }
                    if shown.isEmpty {
                        Text("No matching spaces").foregroundStyle(Theme.muted)
                        if folder != FolderTab.all || !query.isEmpty {
                            Button("Show every space") {
                                query = ""
                                picked = FolderTab.all
                            }
                        }
                    }
                }
            }
            .listRowBackground(Theme.surface)
        }
        .scrollContentBackground(.hidden)
        .background(Theme.bg.ignoresSafeArea())
        .tint(Theme.accent)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        .listSectionSpacing(12)
        .contentMargins(.top, 8, for: .scrollContent)
        #endif
    }

    private func row(_ dest: Vault) -> some View {
        HStack(spacing: 10) {
            SpaceAvatar(vault: dest, fallbackIcon: Forwarding.spaceIcon(for: dest), size: 30).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(dest.name).foregroundStyle(Theme.text)
                Text(SpacePicker.about(dest)).font(.caption).foregroundStyle(Theme.muted)
            }
            .lineLimit(1)
            Spacer(minLength: 0)
            if dest.id == hereId { Text("Here").font(.caption).foregroundStyle(Theme.muted) }
        }
        .contentShape(Rectangle())
    }
}
