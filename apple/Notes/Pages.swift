import NotesKit
import SwiftUI
import UniformTypeIdentifiers

/// What's been moved to the Trash, as the web app's: its photos and files first, then entries as the journal shows
/// them, under the day each was trashed, newest first, narrowed by the journal's filters. They can be read and copied
/// but not changed: a press picks one, and the bar for those picked restores them; Restore is in each one's menu too.
/// Trashed tags are listed after the entries.
struct TrashPage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @State private var filter: StreamFilter
    @State private var picked: Set<String> = []
    @State private var rail = RailPlace()
    @State private var position = ScrollPosition()
    @State private var query = ""
    @State private var searching = false

    init(initialFilter: StreamFilter = StreamFilter(across: true)) {
        _filter = State(initialValue: initialFilter)
    }

    private var inSpace: String? { !filter.across ? filter.vaultId : nil }

    private var items: [Card] {
        let match = Stream.matcher(window.scoped(filter, in: model), today: model.today, sharedInto: model.sharedInto)
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        return model.index.trash.filter { c in
            guard c.isEntry && match(c, nil) else { return false }
            if q.isEmpty { return true }
            return c.displayTitle.lowercased().contains(q) || Doc.plainText(c.content).lowercased().contains(q)
        }.sorted { $0.updatedAt > $1.updatedAt }
    }

    private var tags: [Card] { (filter.isFiltered || !query.trimmingCharacters(in: .whitespaces).isEmpty) ? [] : model.index.trash.filter { $0.type == .tag } }

    var body: some View {
        let items = self.items
        let tags = self.tags
        let baseTitle = inSpace.flatMap { id in model.vault(id).map { "\($0.name) · Trash" } } ?? "Trash"
        VStack(spacing: 0) {
            FilterRow(filter: $filter, pickDates: .constant(false), mode: .trash, space: filter.vaultId == nil || filter.across)
            if searching { PageSearchField(query: $query, placeholder: "Search \(baseTitle)", close: { searching = false; query = "" }) }
            // The rail goes by the day each entry was trashed, newest first, as the web's.
            let days = Self.days(items)
            ScrollViewReader { proxy in
                ScrollView { list(days, items.isEmpty, tags) }
                    .pageRail(keys: days.flatMap { d in d.value.map { _ in d.key } }, ids: days.flatMap { $0.value.map(\.id) },
                        name: { DateKey.relativeDay($0, today: model.today) }, place: rail, position: $position, proxy: proxy, keep: "\(model.accountId) trash")
            }
            if !picked.isEmpty { pickBar }
        }
        .pageBackground()
        .navigationTitle(picked.isEmpty ? baseTitle : "\(picked.count) selected")
        #if os(macOS)
        .navigationSubtitle(picked.isEmpty ? "\(items.count + tags.count)" : "of \(items.count)")
        #endif
        .task { await AttachmentKeeper.shared.sweep(model: model, now: true) }
        .toolbar {
            #if os(macOS)
            if let vaultId = inSpace {
                ToolbarItem(placement: .navigation) { SpaceBackButton(vaultId: vaultId) }
            }
            #endif
            if !picked.isEmpty {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button("Select all") { picked = Set(items.map(\.id)) }
                    Button("Done") { picked = [] }
                    PhoneTail()
                }
            } else {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button { searching.toggle(); if !searching { query = "" } } label: { Label("Search", systemImage: "magnifyingglass") }
                        .keyboardShortcut("/", modifiers: [])
                    if let vaultId = inSpace { SpaceMenuButton(vaultId: vaultId, here: .trash) }
                    PhoneTail()
                }
            }
        }
        .placesPhoneTail()
    }

    /// The entries under the day each was trashed, newest first.
    private static func days(_ items: [Card]) -> [(key: String, value: [Card])] {
        Dictionary(grouping: items) { DateKey.of(Date(ms: $0.updatedAt)) }.sorted { $0.key > $1.key }
    }

    private func list(_ days: [(key: String, value: [Card])], _ empty: Bool, _ tags: [Card]) -> some View {
        let attachmentsShown = !filter.with { $0.vaultId = nil }.isFiltered
        return LazyVStack(alignment: .leading, spacing: 8) {
            if attachmentsShown { TrashedAttachments(vaultId: filter.vaultId) }
            ForEach(days, id: \.key) { day in
                DayBadge(day: day.key, sort: .edited) { _ in }
                ForEach(day.value) { card in trashedEntry(card).id(card.id).railRow(card.id, rail) }
            }
            if empty {
                Text(emptyText(tags))
                    .foregroundStyle(Theme.muted).frame(maxWidth: .infinity).padding(.vertical, 40)
            }
            if !tags.isEmpty {
                Text("Tags").font(.headline).padding(.top, 16)
                ForEach(tags) { tag in trashedTag(tag) }
            }
        }
        .padding(16)
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .coordinateSpace(.named(RailPlace.space))
    }

    private func emptyText(_ tags: [Card]) -> String {
        if filter.isNarrowed { return "Nothing in the Trash matches these filters." }
        if !tags.isEmpty || !AttachmentKeeper.shared.trash.isEmpty { return "No entries in the Trash." }
        return "The Trash is empty. Entries you move to the Trash wait here until you restore them."
    }

    private func trashedEntry(_ card: Card) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            BubbleView(card: card, picked: picked.contains(card.id), onPick: { toggle(card.id) }, picking: true)
            if card.isStack, window.openStacks.contains(card.id) {
                StackCardsView(stack: card)
            }
        }
    }

    private func trashedTag(_ tag: Card) -> some View {
        HStack {
            Label(tag.displayTitle, systemImage: "tag")
            Spacer()
            if model.canWrite(tag) { Button("Restore") { restore([tag.id]) }.buttonStyle(.bordered) }
        }
    }

    private var pickBar: some View {
        let restorable = picked.contains { id in model.card(id).map { model.canRestore($0) } ?? false }
        return HStack(spacing: 12) {
            Text("\(picked.count) selected").fontWeight(.semibold)
            Button { restore(Array(picked)); picked = [] } label: { Label("Restore", systemImage: "arrow.uturn.backward") }
                .buttonStyle(.borderedProminent)
                .disabled(!restorable)
            Button { copyPicked() } label: { Image(systemName: "square.on.square") }
                .buttonStyle(.borderless).help("Copy").accessibilityLabel("Copy")
            Spacer()
            Button { picked = [] } label: { Image(systemName: "xmark") }.buttonStyle(.borderless).accessibilityLabel("Stop selecting")
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(Theme.surface)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
    }

    private func copyPicked() {
        let cards = picked.compactMap { model.card($0) }.sorted { $0.createdAt < $1.createdAt }
        Clipboard.copy(Markdown.entries(cards, index: model.index))
        model.say("Copied \(cards.count)")
    }

    private func toggle(_ id: String) {
        if picked.contains(id) { picked.remove(id) } else { picked.insert(id) }
    }

    private func restore(_ ids: [String]) {
        let ok = ids.filter { id in model.card(id).map { model.canRestore($0) } ?? false }
        guard !ok.isEmpty else { return }
        model.telegram.cancelDeletions(cardIds: ok)
        model.performEach(ok, say: ok.count == 1 ? "Restored" : "Restored \(ok.count)") { repo, id, group in try await repo.setDeleted(id, false, group: group) }
    }
}

/// A page listing what entries hold, newest first under the day each entry was written, each with its entry named
/// under it, pressed to open the entry, as the web's `HeldList`; a count over it, and its own search.
struct HeldList<T: Identifiable, Row: View, Lead: View>: View where T.ID == String {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let title: String
    let noun: (String, String)
    let days: [HeldDay<T>]
    @Binding var filter: StreamFilter
    let filtered: Bool
    let text: (T) -> String
    let empty: String
    let emptyFiltered: String
    var mode: FilterRowMode = .links
    var leadOn = false
    var onClear: (() -> Void)? = nil
    var onAdd: (() -> Void)? = nil
    var addLabel: String = "Add files"
    @ViewBuilder var lead: Lead
    @ViewBuilder var row: (T, Card) -> Row
    @State private var query = ""
    @State private var searching = false
    @State private var rail = RailPlace()
    @State private var position = ScrollPosition()
    @State private var datesFrom: String? = nil

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        let hits = q.isEmpty ? nil : Set(model.searchHits(q).map(\.card.id))
        let shown = days.map { d in HeldDay(day: d.day, items: d.items.filter { hits == nil || hits!.contains($0.card.id) || text($0.item).localizedCaseInsensitiveContains(q) }) }.filter { !$0.items.isEmpty }
        let all = shown.flatMap(\.items)
        VStack(spacing: 0) {
            LibraryFilterRow(filter: $filter, mode: mode, space: filter.vaultId == nil || filter.across, leadOn: leadOn, onClear: onClear) { lead }
            if searching { PageSearchField(query: $query, placeholder: "Search \((!filter.across ? filter.vaultId.flatMap { model.vault($0)?.name } : nil) ?? title)", close: { searching = false; query = "" }) }
            if all.isEmpty {
                ContentUnavailableView {
                    Label(!q.isEmpty ? "No \(noun.1) here have “\(q)”" : (filtered ? "No \(noun.1) here match" : "No \(noun.1) yet"), systemImage: mode == .links ? "link" : "doc")
                } description: {
                    Text(!q.isEmpty ? "Try other words." : (filtered ? emptyFiltered : empty))
                } actions: {
                    if let onAdd, q.isEmpty && !filtered {
                        Button(addLabel, action: onAdd).buttonStyle(.borderedProminent)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        Text(countLine(all.count == 1 ? "1 \(noun.0)" : "\(all.count) \(noun.1)", entries: Set(all.map(\.card.id)).count))
                            .font(.subheadline).foregroundStyle(Theme.muted).padding(.bottom, 8)
                        ForEach(shown) { day in
                            Button { datesFrom = day.day } label: {
                                Text(DateKey.relativeDay(day.day, today: model.today)).font(.system(size: 15, weight: .semibold)).foregroundStyle(Theme.text)
                            }
                            .buttonStyle(.plain)
                            .padding(.top, 12).padding(.bottom, 6)
                            ForEach(day.items, id: \.item.id) { pair in
                                VStack(alignment: .leading, spacing: 4) {
                                    row(pair.item, pair.card)
                                    Button { window.openEntry = pair.card.id } label: {
                                        HStack(spacing: 2) {
                                            Text(pair.card.displayTitle.isEmpty ? "Untitled" : pair.card.displayTitle).lineLimit(1)
                                            Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                                        }
                                        .font(.caption).foregroundStyle(Theme.muted)
                                    }
                                    .buttonStyle(.plain)
                                    .help("Open the entry")
                                    .padding(.leading, 4)
                                }
                                .padding(.bottom, 10)
                                .contextMenu {
                                    Button("Open entry") { window.openEntry = pair.card.id }
                                    Button("Show in journal") { window.page = .journal(StreamFilter()); window.lastSaved = pair.card.id }
                                }
                                .id(pair.item.id)
                                .railRow(pair.item.id, rail)
                            }
                        }
                    }
                    .padding(16)
                    .frame(maxWidth: 760, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .coordinateSpace(.named(RailPlace.space))
                }
                // Each one by the day its entry was written, as the web's.
                .pageRail(keys: shown.flatMap { d in d.items.map { _ in d.day } }, ids: all.map(\.item.id),
                    name: { DateKey.relativeDay($0, today: model.today) }, place: rail, position: $position, proxy: proxy, keep: "\(model.accountId) \(title)")
                .overlay(alignment: .bottomTrailing) {
                    if all.count > 15 {
                        ScrollTopBottomButtons(
                            onTop: { withAnimation { position.scrollTo(edge: .top) } },
                            onBottom: { withAnimation { position.scrollTo(edge: .bottom) } }
                        )
                    }
                }
                }
            }
        }
        .pageBackground()
        .navigationTitle((!filter.across ? filter.vaultId.flatMap { model.vault($0)?.name } : nil) ?? title)
        // As the web's: a search button (or /) opens a field under the filters, narrowing the page as it's typed.
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if let onAdd {
                    Button(action: onAdd) { Label(addLabel, systemImage: "plus") }
                }
                Button { searching.toggle(); if !searching { query = "" } } label: { Label("Search", systemImage: "magnifyingglass") }
                    .keyboardShortcut("/", modifiers: [])
                if !filter.across, let vaultId = filter.vaultId {
                    SpaceMenuButton(vaultId: vaultId)
                }
                PhoneTail()
            }
        }
        .placesPhoneTail()
        .sheet(id: $datesFrom) { day in DatesDialog(filter: $filter, startDay: day) }
    }
}

/// Every web link in the journal's entries, as the cards under an entry show them but with each one's whole address,
/// and the page's title and picture when it can be previewed (not in an encrypted vault).
struct LinksPage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @State private var filter: StreamFilter

    init(initialFilter: StreamFilter = StreamFilter(across: true)) {
        _filter = State(initialValue: initialFilter)
    }

    struct Link: Identifiable { let id: String }

    var body: some View {
        let days = HeldDay<Link>.of(model, window, filter, once: false) { card in
            ([card.content] + card.morePages).flatMap { Doc.linkUrls($0) }.map(Link.init)
        }
        HeldList(title: "Links", noun: ("link", "links"), days: days, filter: $filter, filtered: filter.isNarrowed, text: { $0.id },
            empty: "Paste or type a web address into an entry and it shows here.",
            emptyFiltered: "Take a filter off above, or pick another.", mode: .links) {
            EmptyView()
        } row: { link, card in
            LinkCard(url: link.id, previewing: model.vault(card.vaultId)?.isEncrypted == false, address: true)
        }
    }
}

/// Every file attached to the journal's entries, as chips that open the file or save it, and a voice message as it
/// plays in its entry, with its transcript; videos are on the Photos page. A switch shows one kind alone.
struct FilesPage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @State private var filter: StreamFilter
    @State private var kind: FileKind?
    @State private var addingFiles = false

    init(initialFilter: StreamFilter = StreamFilter(across: true)) {
        _filter = State(initialValue: initialFilter)
    }

    private var inSpace: String? { !filter.across ? filter.vaultId : nil }
    private var canUpload: Bool {
        guard let vid = inSpace, let v = model.vault(vid) else { return false }
        return !model.lockedVaults.contains(vid) && v.withheld != true && !model.viewOnly && v.canPost
    }

    var body: some View {
        let every = HeldDay<Doc.FileInfo>.of(model, window, filter, once: true) { card in
            ([card.content] + card.morePages).flatMap(Doc.files).filter { !$0.isVideo }
        }
        let held = Set(every.flatMap { $0.items.map { FileKind.of($0.item) } })
        let kinds = FileKind.allCases.filter { held.contains($0) || $0 == kind }
        let days = kind.map { k in every.map { HeldDay(day: $0.day, items: $0.items.filter { FileKind.of($0.item) == k }) }.filter { !$0.items.isEmpty } } ?? every
        HeldList(title: "Files", noun: ("file", "files"), days: days, filter: $filter, filtered: filter.isNarrowed || kind != nil, text: { $0.name },
            empty: "Attach one to an entry with the paperclip\(canUpload ? ", or add it here" : "").",
            emptyFiltered: "Take a filter off above, or pick another.",
            mode: .files, leadOn: kind != nil, onClear: { kind = nil }, onAdd: canUpload ? { addingFiles = true } : nil, addLabel: "Add files") {
            if kinds.count > 1 || kind != nil {
                PickMenuChip(title: "Type", label: kind?.label ?? "Type", isSet: kind != nil) {
                    [FilterPickItem(id: "any", label: "Any type", checked: kind == nil) { kind = nil }] +
                    kinds.map { k in
                        FilterPickItem(id: k.rawValue, label: k.label, icon: k.symbol, checked: kind == k) { kind = k }
                    }
                }
            }
        } row: { file, card in
            FileChip(file: file, vaultId: card.vaultId)
        }
        .fileImporter(isPresented: $addingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result, let vid = inSpace else { return }
            Task {
                var ready: [(kind: String, node: JSONValue, caption: String)] = []
                for url in urls {
                    let type = UTType(filenameExtension: url.pathExtension)
                    let data = await Task.detached { () -> Data? in
                        let scoped = url.startAccessingSecurityScopedResource()
                        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                        return try? Data(contentsOf: url)
                    }.value
                    guard let data else { continue }
                    let mime = type?.preferredMIMEType ?? "application/octet-stream"
                    do {
                        let node = try await Attachments.shared.addFile(data, name: url.lastPathComponent, mime: mime, vaultId: vid, model: model)
                        ready.append((mime.hasPrefix("audio/") ? "audio" : "file", node, ""))
                    } catch {
                        model.say(error.localizedDescription)
                    }
                }
                if !ready.isEmpty {
                    let ids = await model.savePureMedia(items: ready, vaultId: vid, tags: filter.tagId.map { [$0] } ?? [])
                    if !ids.isEmpty { await Attachments.shared.tellKept(ready.map(\.node), vaultId: vid, model: model, sent: true) }
                }
            }
        }
    }
}

/// What sort of file one is, for the Files page's switch, as the web's `fileKind`.
enum FileKind: String, CaseIterable, Hashable {
    case pdf, document, spreadsheet, slides, audio, image, video, archive, other

    var label: String {
        switch self {
        case .pdf: "PDFs"
        case .document: "Documents"
        case .spreadsheet: "Spreadsheets"
        case .slides: "Slides"
        case .audio: "Audio"
        case .image: "Images"
        case .video: "Video"
        case .archive: "Archives"
        case .other: "Other"
        }
    }

    var symbol: String {
        switch self {
        case .pdf: "doc.richtext"
        case .document: "doc.text"
        case .spreadsheet: "tablecells"
        case .slides: "rectangle.on.rectangle"
        case .audio: "waveform"
        case .image: "photo"
        case .video: "film"
        case .archive: "doc.zipper"
        case .other: "doc"
        }
    }

    private static let byExtension: [String: FileKind] = {
        var out: [String: FileKind] = [:]
        let lists: [(FileKind, String)] = [
            (.pdf, "pdf"), (.document, "doc docx odt rtf txt md markdown pages epub tex"), (.spreadsheet, "csv tsv xls xlsx xlsm ods numbers"),
            (.slides, "ppt pptx odp key"), (.audio, "mp3 m4a wav aac oga ogg opus flac aif aiff weba"),
            (.image, "jpg jpeg png gif webp heic heif avif svg tif tiff bmp"), (.video, "mp4 m4v mov webm mkv avi"), (.archive, "zip gz tgz tar 7z rar bz2 xz"),
        ]
        for (kind, exts) in lists { for e in exts.split(separator: " ") { out[String(e)] = kind } }
        return out
    }()

    static func of(_ file: Doc.FileInfo) -> FileKind {
        let ext = file.name.split(separator: ".").count > 1 ? String(file.name.split(separator: ".").last!).lowercased() : nil
        let mime = (file.mime ?? "").split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
        let parts = mime.split(separator: "/").map(String.init)
        let top = parts.first ?? "", sub = parts.count > 1 ? parts[1] : ""
        if top == "audio" { return .audio }
        if top == "video" { return .video }
        if let ext, let k = byExtension[ext] { return k }
        if sub == "pdf" { return .pdf }
        if top == "image" { return .image }
        if sub.contains("spreadsheet") || sub.contains("excel") || sub.contains("csv") { return .spreadsheet }
        if sub.contains("presentation") || sub.contains("powerpoint") { return .slides }
        if ["zip", "compressed", "tar", "rar", "7z"].contains(where: sub.contains) { return .archive }
        if top == "text" || ["wordprocessing", "msword", "rtf", "opendocument.text", "epub"].contains(where: sub.contains) { return .document }
        return .other
    }
}

/// What words find, for Search and, on a phone, the search field under the list of spaces.
struct SearchResults: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let query: String

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        // Kept to the folder picked above the list of spaces, as the other views across spaces are.
        let scope = window.folderScope(in: model)
        let vaultNames = Dictionary(uniqueKeysWithValues: model.vaults.map { ($0.id, $0.name) })
        let hits = q.isEmpty ? [] : model.searchHits(q).filter { window.inFolder($0.card, in: model) }
        let matchedSpaces = q.isEmpty ? [] : model.shownVaults.filter { (scope?.ids.contains($0.id) ?? true) && $0.name.localizedCaseInsensitiveContains(q) }.prefix(5)
        List {
            if let scope {
                HStack(spacing: 4) {
                    Text("In \(scope.folder.label) only.").foregroundStyle(Theme.muted)
                    Button("Search every space") { window.pickedFolderId = FolderTab.all }.buttonStyle(.borderless)
                }
                .font(.subheadline)
                .listRowBackground(Color.clear)
            }
            if !matchedSpaces.isEmpty {
                SearchSpacesSection(spaces: Array(matchedSpaces)) { v in
                    window.page = Page.forSpace(v, locked: model.lockedVaults.contains(v.id))
                }
            }
            ForEach(hits, id: \.card.id) { hit in
                let meta = searchResultMeta(for: hit.card, vaultNames: vaultNames, today: model.today)
                Button {
                    if hit.card.type == .tag { window.page = .journal(StreamFilter(tagId: hit.card.id)) } else { window.openEntry = hit.card.id }
                } label: {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: hit.card.type == .tag ? "tag" : hit.card.type == .todo ? "checkmark.square" : "doc.text").foregroundStyle(Theme.muted).frame(width: 20)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 8) {
                                Text(hit.card.displayTitle).fontWeight(.semibold).lineLimit(1)
                                Spacer(minLength: 4)
                                if !meta.isEmpty {
                                    Text(meta).font(.caption2).foregroundStyle(Theme.muted).lineLimit(1)
                                }
                            }
                            if !hit.snippet.isEmpty {
                                Text(hit.snippet).font(.subheadline).foregroundStyle(Theme.muted).lineLimit(2)
                            }
                        }
                    }
                }
                .buttonStyle(.plain)
                .listRowBackground(Theme.surface)
            }
            if !q.isEmpty && hits.isEmpty && matchedSpaces.isEmpty {
                Text(model.readySearch == nil ? "Searching…" : "No results for “\(q)”.").foregroundStyle(Theme.muted).listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .pageBackground()
    }
}

/// Cmd+K: any page or action, and any entry, from the keyboard.
struct CommandPalette: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    #endif
    @Environment(\.dismiss) private var dismiss
    @State private var query: String
    @State private var kind: SearchKind = .all
    @State private var includeArchived = false
    @FocusState private var focused: Bool

    init(initialQuery: String = "") {
        _query = State(initialValue: initialQuery)
    }

    private enum SearchKind: CaseIterable, Identifiable {
        case all, note, todo, photo, link, file, tag
        var id: Self { self }
        var label: String {
            switch self {
            case .all: "All"
            case .note: "Notes"
            case .todo: "Todos"
            case .photo: "Photos"
            case .link: "Links"
            case .file: "Files"
            case .tag: "Tags"
            }
        }
    }

    private struct ContentKinds: OptionSet {
        let rawValue: UInt8
        static let photo = Self(rawValue: 1 << 0)
        static let link = Self(rawValue: 1 << 1)
        static let file = Self(rawValue: 1 << 2)
        static let all: Self = [.photo, .link, .file]
    }

    private static func contentKinds(_ card: Card) -> ContentKinds {
        guard card.type != .tag else { return [] }
        var kinds: ContentKinds = []
        let pages = [card.content] + card.morePages
        for page in pages {
            Doc.walk(page) { n in
                if kinds == .all { return }
                let type = n["type"]?.stringValue
                if type == "photo", n["attrs"]?["id"]?.stringValue != nil {
                    kinds.insert(.photo)
                } else if type == "file", n["attrs"]?["id"]?.stringValue != nil {
                    kinds.insert(.file)
                    // Videos are stored as file nodes but also belong under Photos.
                    if n["attrs"]?["mime"]?.stringValue?.hasPrefix("video/") == true {
                        kinds.insert(.photo)
                    }
                } else if type == "text", !kinds.contains(.link) {
                    let hasLinkMark = n["marks"]?.arrayValue?.contains { m in
                        m["type"]?.stringValue == "link" && (m["attrs"]?["href"]?.stringValue?.lowercased().hasPrefix("http") == true)
                    } == true
                    if hasLinkMark || (n["text"]?.stringValue.map { $0.contains("http://") || $0.contains("https://") } == true) {
                        kinds.insert(.link)
                    }
                }
            }
            if kinds == .all { break }
        }
        return kinds
    }

    private static func summarizeKinds(_ hits: [CardSearch.Hit]) -> (tagged: [(hit: CardSearch.Hit, kinds: ContentKinds)], counts: [SearchKind: Int]) {
        var counts: [SearchKind: Int] = [.all: hits.count]
        var tagged: [(hit: CardSearch.Hit, kinds: ContentKinds)] = []
        tagged.reserveCapacity(hits.count)
        for hit in hits {
            let kinds = contentKinds(hit.card)
            switch hit.card.type {
            case .note: counts[.note, default: 0] += 1
            case .todo: counts[.todo, default: 0] += 1
            case .tag: counts[.tag, default: 0] += 1
            }
            if kinds.contains(.photo) { counts[.photo, default: 0] += 1 }
            if kinds.contains(.link) { counts[.link, default: 0] += 1 }
            if kinds.contains(.file) { counts[.file, default: 0] += 1 }
            tagged.append((hit, kinds))
        }
        return (tagged, counts)
    }

    private static func matches(_ card: Card, kinds: ContentKinds, filter kind: SearchKind) -> Bool {
        switch kind {
        case .all: true
        case .note: card.type == .note
        case .todo: card.type == .todo
        case .tag: card.type == .tag
        case .photo: kinds.contains(.photo)
        case .link: kinds.contains(.link)
        case .file: kinds.contains(.file)
        }
    }

    struct Command: Identifiable {
        let id: String
        let icon: String
        let run: () -> Void
    }

    private var commands: [Command] {
        var list = Page.destinations.map { d in Command(id: d.title, icon: d.icon) { window.page = d.page } }
        #if os(macOS)
        list.append(Command(id: window.sidebarHidden ? "Show sidebar" : "Hide sidebar", icon: "sidebar.left") {
            window.sidebarHidden.toggle()
        })
        list.append(Command(id: "New tab", icon: "plus.rectangle.on.rectangle") {
            _ = window.openNewTab(in: model)
        })
        list.append(Command(id: "New window", icon: "macwindow.badge.plus") {
            openWindow(value: WindowRequest())
        })
        if window.canReopenClosedTab {
            list.append(Command(id: "Reopen closed tab", icon: "arrow.uturn.backward.square") {
                _ = window.reopenClosedTab()
            })
        }
        if window.tabs.count > 1 {
            list.append(Command(id: "Next tab", icon: "arrow.right.square") {
                window.selectRelativeTab(1)
            })
            list.append(Command(id: "Previous tab", icon: "arrow.left.square") {
                window.selectRelativeTab(-1)
            })
            list.append(Command(id: "Close tab", icon: "xmark.square") {
                _ = window.closeTab(window.activeTabId)
            })
        }
        #endif
        return list + [
            Command(id: "Undo", icon: "arrow.uturn.backward") { model.undo() },
            Command(id: "Redo", icon: "arrow.uturn.forward") { model.redo() },
            Command(id: "Lock private spaces", icon: "lock") { model.lockAll() },
            // Once the palette is gone from the picture.
            Command(id: "Report a problem", icon: "exclamationmark.bubble") { Task { try? await Task.sleep(for: .milliseconds(500)); Feedback.shared.here(model) } },
            Command(id: "Suggest something", icon: "star") { Feedback.shared.ask(.init(kind: .idea), model: model) },
            Command(id: "Help and feedback", icon: "questionmark.circle") { Feedback.shared.openPage = true; window.page = .settings },
        ]
    }

    /// Typed text with markers (`[]`, `#tag`, `@friday`) is offered for saving first; other text lists spaces,
    /// commands, entries, then saving.
    private var marked: Bool {
        query.firstMatch(of: /(^|\s)(\[[ xX]?\]|TODO\s|#[\p{L}\p{N}_-]+|@[\p{L}\p{N}:-]+)/) != nil
    }

    private func saveTyped() {
        let entries = EntryParser.parseEntries(query, today: model.today)
        guard !entries.isEmpty else { return }
        let filter = window.page.filter ?? StreamFilter()
        Task {
            if case .saved(let ids, _) = await model.save(entries, SaveOptions(journal: filter, today: model.today)) {
                model.say("Saved \(ids.count == 1 ? "it" : "\(ids.count) entries")", undoable: true)
            }
        }
        dismiss()
    }

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        let vaultNames = Dictionary(uniqueKeysWithValues: model.vaults.map { ($0.id, $0.name) })
        let matching = marked ? [] : commands.filter { q.isEmpty || $0.id.localizedCaseInsensitiveContains(q) }
        let allHits = q.isEmpty ? [] : model.searchHits(q).filter { includeArchived || $0.card.type == .tag || !$0.card.archived }
        let (taggedHits, kindCounts) = Self.summarizeKinds(allHits)
        let hits: [CardSearch.Hit] = kind == .all
            ? Array(allHits.prefix(25))
            : Array(taggedHits.lazy.filter { Self.matches($0.hit.card, kinds: $0.kinds, filter: kind) }.prefix(25).map(\.hit))
        let matchedSpaces = q.isEmpty ? [] : model.shownVaults.filter { $0.name.localizedCaseInsensitiveContains(q) }.prefix(5)
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(Theme.muted)
                TextField("Search notes, photos, spaces or run a command", text: $query)
                    .textFieldStyle(.plain)
                    .font(.body)
                    .focused($focused)
                    .onSubmit {
                        if marked {
                            saveTyped()
                        } else if kind == .all, let space = matchedSpaces.first {
                            window.page = Page.forSpace(space, locked: model.lockedVaults.contains(space.id))
                            dismiss()
                        } else if kind == .all, let first = matching.first {
                            first.run()
                            dismiss()
                        } else if let hit = hits.first {
                            if hit.card.type == .tag { window.page = .journal(StreamFilter(tagId: hit.card.id)) } else { window.openEntry = hit.card.id }
                            dismiss()
                        } else if !q.isEmpty {
                            saveTyped()
                        }
                    }
                if !query.isEmpty {
                    Button { query = ""; kind = .all } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.muted)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .background(Theme.surface)
            if !q.isEmpty && !marked {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(SearchKind.allCases) { k in
                            let n = kindCounts[k] ?? 0
                            if k == .all || n > 0 || kind == k {
                                filterChip(n > 0 ? "\(k.label) \(n)" : k.label, active: kind == k) { kind = k }
                            }
                        }
                        filterChip("Archived", active: includeArchived) { includeArchived.toggle() }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                }
                .background(Theme.bg)
            }
            Divider()
            List {
                if marked {
                    Button(action: saveTyped) { Label("Save “\(q)”", systemImage: "square.and.arrow.down") }.buttonStyle(.plain)
                        .listRowBackground(Theme.surface)
                }
                if !matchedSpaces.isEmpty && kind == .all {
                    SearchSpacesSection(spaces: Array(matchedSpaces)) { v in
                        window.page = Page.forSpace(v, locked: model.lockedVaults.contains(v.id))
                        dismiss()
                    }
                }
                if !matching.isEmpty && kind == .all {
                    Section("Commands") {
                        ForEach(matching) { c in
                            Button { c.run(); dismiss() } label: { Label(c.id, systemImage: c.icon) }.buttonStyle(.plain)
                                .listRowBackground(Theme.surface)
                        }
                    }
                }
                if !hits.isEmpty {
                    Section("Entries") {
                        ForEach(hits, id: \.card.id) { hit in
                            let meta = searchResultMeta(for: hit.card, vaultNames: vaultNames, today: model.today)
                            Button {
                                if hit.card.type == .tag { window.page = .journal(StreamFilter(tagId: hit.card.id)) } else { window.openEntry = hit.card.id }
                                dismiss()
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 8) {
                                        Text(hit.card.displayTitle).fontWeight(.medium).lineLimit(1)
                                        Spacer(minLength: 4)
                                        if !meta.isEmpty {
                                            Text(meta).font(.caption2).foregroundStyle(Theme.muted).lineLimit(1)
                                        }
                                    }
                                    if !hit.snippet.isEmpty {
                                        Text(hit.snippet).font(.caption).foregroundStyle(Theme.muted).lineLimit(2)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                            .listRowBackground(Theme.surface)
                        }
                    }
                }
                if !q.isEmpty && !marked {
                    Section {
                        Button(action: saveTyped) { Label("Save “\(q)” as a note", systemImage: "square.and.pencil") }.buttonStyle(.plain)
                            .listRowBackground(Theme.surface)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
        }
        .background(Theme.bg)
        .tint(Theme.accent)
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 360)
        #endif
        .onChange(of: query.trimmingCharacters(in: .whitespaces).isEmpty) { _, empty in
            if empty { kind = .all }
        }
        .onAppear { focused = true }
    }

    private func filterChip(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.caption.weight(active ? .semibold : .regular))
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Capsule().fill(active ? Theme.accentSoft : Theme.sunken))
                .foregroundStyle(active ? Theme.accent : Theme.text)
        }
        .buttonStyle(.plain)
    }
}

private func searchResultMeta(for card: Card, vaultNames: [String: String], today: String) -> String {
    let spaceName = vaultNames[card.vaultId]
    let day = DateKey.relativeDay(DateKey.of(Date(ms: card.createdAt)), today: today)
    return [spaceName, card.type != .tag && card.archived ? "Archived" : nil, day].compactMap(\.self).joined(separator: " · ")
}

private struct SearchSpacesSection: View {
    @Environment(AppModel.self) private var model
    let spaces: [Vault]
    let open: (Vault) -> Void

    var body: some View {
        Section("Spaces") {
            ForEach(spaces) { v in
                Button { open(v) } label: {
                    Label(v.name, systemImage: model.lockedVaults.contains(v.id) ? "lock" : "doc.text")
                }
                .buttonStyle(.plain)
                .listRowBackground(Theme.surface)
            }
        }
    }
}

