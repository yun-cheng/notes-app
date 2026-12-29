import NotesKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// What entries hold, for the Photos, Links and Files pages, as the web's `entryDays`: the journal's entries the filter
/// leaves, newest first, by the day each was written; each thing in an entry's pages once, and with `once`, a thing in
/// two entries (a template's copy) once, with the newer.
struct HeldDay<T: Identifiable>: Identifiable where T.ID == String {
    let day: String
    var items: [(item: T, card: Card)]
    var id: String { day }

    @MainActor
    static func of(_ model: AppModel, _ window: WindowState, _ filter: StreamFilter, once: Bool, take: (Card) -> [T]) -> [HeldDay<T>] {
        var f = window.scoped(filter, in: model)
        f.sort = .newest
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let rawCards: [Card] = Stream.items(model.index, f, today: model.today, sharedInto: model.sharedInto).map(\.card)
        let scopedFeedSettings = f.vaultId.flatMap { model.vault($0)?.chat?.feed }
        let visibleCards = rawCards.filter { card in
            !card.viewOnce
                && !card.isExpired(chat: model.vault(card.vaultId)?.chat, now: now)
                && !FeedDigest.isFeedCardSensitive(card.feed, settings: model.vault(card.vaultId)?.chat?.feed)
                && !FeedDigest.isFeedCardSensitive(card.feed, settings: scopedFeedSettings)
        }
        let cards = visibleCards.sorted { a, b in
            a.createdAt != b.createdAt ? a.createdAt > b.createdAt : a.id < b.id
        }
        var seen = Set<String>()
        var days: [HeldDay<T>] = []
        for card in cards {
            var mine = Set<String>()
            let found = take(card).filter { !seen.contains($0.id) && mine.insert($0.id).inserted }
            guard !found.isEmpty else { continue }
            let day = Stream.entryDay(card)
            if days.last?.day != day { days.append(HeldDay(day: day, items: [])) }
            for t in found {
                if once { seen.insert(t.id) }
                days[days.count - 1].items.append((t, card))
            }
        }
        return days
    }
}

/// The library pages' filter row, delegating to `FilterRow` with its page's mode, optional lead control, and Layout menu when in a space.
struct LibraryFilterRow<Lead: View>: View {
    @Binding var filter: StreamFilter
    var mode: FilterRowMode = .photos
    var space = true
    var leadOn = false
    var onClear: (() -> Void)? = nil
    @ViewBuilder var lead: Lead

    private var layout: SpaceLayout {
        switch mode {
        case .photos: .photos
        case .links: .links
        case .files: .files
        default: .list
        }
    }

    var body: some View {
        FilterRow(filter: $filter, pickDates: .constant(false), mode: mode, space: space, leadOn: leadOn, onClear: onClear, lead: {
            lead
        }, end: {
            LayoutMenu(current: layout, filter: filter)
                .padding(.trailing, 8)
        })
    }
}

/// "17 photos and 2 videos, in 12 entries", "3 links, in 2 entries".
func countLine(_ what: String, entries: Int) -> String {
    "\(what), in \(entries == 1 ? "1 entry" : "\(entries.formatted()) entries")"
}

/// Each photo's width over its height, once it's been shown, kept on this device, so the Photos page lays out at once
/// next time, as the web keeps them.
@MainActor
@Observable
final class PhotoShapes {
    static let shared = PhotoShapes()
    private static let storeKey = AppBuild.kept("photoShapes")
    private(set) var ratios: [String: Double] = (UserDefaults.standard.dictionary(forKey: AppBuild.kept("photoShapes")) as? [String: Double]) ?? [:]
    @ObservationIgnored private var privateIds: Set<String> = []

    func keep(_ id: String, _ ratio: Double, persist: Bool = true) {
        guard ratio.isFinite, ratio > 0, abs((ratios[id] ?? 1) - ratio) >= 0.01 else { return }
        ratios[id] = ratio
        if !persist { privateIds.insert(id) }
        if ratios.count > 12000 { ratios = Dictionary(uniqueKeysWithValues: ratios.prefix(10000).map { ($0.key, $0.value) }) }
        version += 1
        guard persist, saving == nil else { return }
        saving = Task {
            try? await Task.sleep(for: .seconds(1))
            let persistable = ratios.filter { !privateIds.contains($0.key) }
            UserDefaults.standard.set(persistable, forKey: Self.storeKey)
            saving = nil
        }
    }

    func clearPrivate() {
        guard !privateIds.isEmpty else { return }
        for id in privateIds { ratios.removeValue(forKey: id) }
        privateIds.removeAll()
        version += 1
    }

    func reset() {
        saving?.cancel()
        saving = nil
        privateIds.removeAll()
        ratios = (UserDefaults.standard.dictionary(forKey: Self.storeKey) as? [String: Double]) ?? [:]
        version += 1
    }

    /// Goes up with each shape learned.
    private(set) var version = 0
    @ObservationIgnored private var saving: Task<Void, Never>?
}

/// Days of photos, each as its width over its height, laid out as the web's `layoutPhotos`: whole photos in rows of
/// about one height that fill the width; a day that fits in what's left of a row goes on beside the one before, under
/// its own heading.
enum PhotoLayout {
    struct Box { var x: CGFloat = 0, y: CGFloat = 0, w: CGFloat = 0, h: CGFloat = 0 }
    struct Options { var width: CGFloat, row: CGFloat, gap: CGFloat, dayGap: CGFloat, head: CGFloat }

    static func options(_ width: CGFloat) -> Options {
        width < 600 ? Options(width: width, row: 120, gap: 3, dayGap: 12, head: 40) : Options(width: width, row: 200, gap: 4, dayGap: 16, head: 44)
    }

    static func layout(_ days: [[Double]], _ o: Options) -> (tiles: [[Box]], heads: [Box], height: CGFloat) {
        struct Item { let d: Int, i: Int, r: CGFloat }
        let W = max(1, o.width), H = o.row
        func gaps(_ line: [Item]) -> CGFloat { line.indices.dropFirst().reduce(0) { $0 + (line[$1].d == line[$1 - 1].d ? o.gap : o.dayGap) } }
        func sumR(_ line: [Item]) -> CGFloat { line.reduce(0) { $0 + $1.r } }
        func widthAt(_ line: [Item], _ h: CGFloat) -> CGFloat { sumR(line) * h + gaps(line) }
        func fitted(_ line: [Item]) -> CGFloat { (W - gaps(line)) / sumR(line) }
        var lines: [(items: [Item], h: CGFloat)] = []
        var line: [Item] = []
        func close(_ h: CGFloat) { if !line.isEmpty { lines.append((line, h)) }; line = [] }
        func closeShort() { if !line.isEmpty { close(widthAt(line, H) >= W * 0.8 ? fitted(line) : H) } }
        for (d, ratios) in days.enumerated() {
            let items = ratios.enumerated().map { Item(d: d, i: $0.offset, r: $0.element > 0 && $0.element.isFinite ? CGFloat($0.element) : 1) }
            guard !items.isEmpty else { continue }
            if !line.isEmpty {
                if widthAt(line + items, H) <= W { line += items; continue }
                closeShort()
            }
            for item in items {
                let next = line + [item]
                if !line.isEmpty && widthAt(next, H) > W {
                    let shrunk = fitted(next), grown = fitted(line)
                    if abs(shrunk - H) <= abs(grown - H) { line = next; close(shrunk); continue }
                    close(grown)
                    line = [item]
                } else {
                    line = next
                }
                if line.count == 1 && widthAt(line, H) > W { close(fitted(line)) }
            }
        }
        if !line.isEmpty { close(widthAt(line, H) > W ? fitted(line) : H) }
        var tiles: [[Box]] = days.map { Array(repeating: Box(), count: $0.count) }
        var heads: [Box] = days.map { _ in Box() }
        var y: CGFloat = 0
        for (n, l) in lines.enumerated() {
            if n > 0 { y += o.gap }
            let top = l.items.contains { $0.i == 0 } ? y + o.head : y
            var x: CGFloat = 0
            for (k, it) in l.items.enumerated() {
                if k > 0 { x += it.d == l.items[k - 1].d ? o.gap : o.dayGap }
                let w = it.r * l.h
                tiles[it.d][it.i] = Box(x: x, y: top, w: w, h: l.h)
                if it.i == 0 { heads[it.d] = Box(x: x, y: y, w: 0, h: o.head) }
                if l.items.contains(where: { $0.d == it.d && $0.i == 0 }) { heads[it.d].w = x + w - heads[it.d].x }
                x += w
            }
            y = top + l.h
        }
        return (tiles, heads, y)
    }
}

/// What the Photos page shows, worked out again only when something it's made of changes: drawing the page happens with
/// every half screen scrolled, and reading thousands of entries' photos each time made it stutter.
@MainActor
final class PhotoShelf {
    typealias Item = PhotosPage.Item

    /// Everything the content depends on. The versions stand for the entries and what a search found in them.
    struct Key: Equatable {
        var index: Int
        var filter: StreamFilter
        var today: String
        var sharedInto: SharedInto
        var kind: PhotosPage.Kind
        var favoritesOnly: Bool
        var query: String
        var search: Int
        var photoText: Int
        var semantic: Set<String>
        var stacks: Bool
        var unstacked: Set<String>
        var topPicks: [String: String]
        /// What photos taken moments apart look like, by version (`PhotoLooks`).
        var looks: Int
        /// Where photos were taken, and whether the towns are read, for trips.
        var places: [String: KnownPhotoPlace]
        var towns: Bool
        /// Selected person filter (AND) and search-matched person photo IDs (OR).
        var personId: String?
        var selectedPersonPhotoIds: Set<String>
        var queryPersonPhotoIds: Set<String>
        var sensitiveSignature: [String]
    }

    struct Day {
        let day: String
        var items: [Item] = []
        var slots: [PhotoStackSlot<Item>] = []
    }

    struct Content {
        /// By the day each was taken (`PhotoInfo.shotAt`), newest first, as `photos.ts`.
        var days: [Day] = []
        var all: [Item] = []
        var facts: [String: PhotoFacts] = [:]
        var memories: [PhotoMemory<Item>] = []
        /// Each photo's shape as its entry says it, for those not yet seen here.
        var told: [String: Double] = [:]
        var count = ""
        /// Each tile's day and photo, for the rail.
        var railKeys: [String] = []
        var railIds: [String] = []
    }

    typealias Laid = (tiles: [[PhotoLayout.Box]], heads: [PhotoLayout.Box], height: CGFloat)

    private var key: Key?
    private var content = Content()
    private var contentVersion = 0
    private var laidFor: (content: Int, shapes: Int, width: CGFloat)?
    private var laid: Laid = ([], [], 0)

    func content(_ key: Key, model: AppModel) -> Content {
        guard key != self.key else { return content }
        self.key = key
        contentVersion += 1
        content = Self.make(key, model)
        return content
    }

    func layout(_ width: CGFloat) -> Laid {
        let shapes = PhotoShapes.shared
        let now = (content: contentVersion, shapes: shapes.version, width: width)
        if let was = laidFor, was == now { return laid }
        laidFor = now
        laid = Self.lay(content.days, told: content.told, width)
        return laid
    }

    static func lay(_ days: [Day], told: [String: Double], _ width: CGFloat) -> Laid {
        PhotoLayout.layout(days.map { $0.slots.map { slot in
            let m = slot.top.media
            if let r = PhotoShapes.shared.ratios[m.id] ?? told[m.id] { return r }
            if case .video(let f) = m, let w = f.width, let h = f.height, h > 0 { return w / h }
            return 1
        } }, PhotoLayout.options(width))
    }

    /// The photos of these days taken moments apart, by the photo shown, with their space: those worth looking at.
    static func bursts(_ content: Content, days: [Int]) -> [String: String] {
        var wanted: [String: String] = [:]
        for d in days where d < content.days.count {
            for item in PhotoStacks.burstCandidates(content.days[d].items, factsOf: { content.facts[$0.id] }, isVideo: isVideo) {
                wanted[Doc.displayPhotoId(item.id, facts: content.facts[item.id])] = item.card.vaultId
            }
        }
        return wanted
    }

    private static func isVideo(_ item: Item) -> Bool { if case .video = item.media { true } else { false } }

    private static func make(_ key: Key, _ model: AppModel) -> Content {
        var filter = key.filter
        let range = filter.when.map { Stream.whenRange($0, today: key.today) }
        filter.when = nil
        filter.sort = .newest
        let searching = !key.query.isEmpty
        let hits = searching ? Set(model.textSearchHits(key.query).map(\.card.id)) : []
        let read = searching ? model.photoTextMatches(key.query) : []
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let rawCards: [Card] = Stream.items(model.index, filter, today: key.today, sharedInto: key.sharedInto).map(\.card)
        let scopedFeedSettings = filter.vaultId.flatMap { model.vault($0)?.chat?.feed }
        let visibleCards = rawCards.filter { card in
            !card.viewOnce
                && !card.isExpired(chat: model.vault(card.vaultId)?.chat, now: now)
                && !FeedDigest.isFeedCardSensitive(card.feed, settings: model.vault(card.vaultId)?.chat?.feed)
                && !FeedDigest.isFeedCardSensitive(card.feed, settings: scopedFeedSettings)
        }
        let cards = visibleCards.sorted { a, b in
            a.createdAt != b.createdAt ? a.createdAt > b.createdAt : a.id < b.id
        }

        var out = Content()
        var seen = Set<String>()
        var placed: [(item: Item, day: String, at: Int64, order: Int)] = []
        for card in cards {
            let pages = [card.content] + card.morePages
            let media = pages.flatMap(Doc.media).filter { m in
                if seen.contains(m.id) { return false }
                switch (key.kind, m) {
                case (.photos, .video), (.videos, .photo): return false
                default:
                    if key.personId != nil, !key.selectedPersonPhotoIds.contains(m.id) { return false }
                    return !searching || hits.contains(card.id) || read.contains(m.id) || key.semantic.contains(m.id) || key.queryPersonPhotoIds.contains(m.id)
                }
            }
            guard !media.isEmpty else { continue }
            var facts: [String: PhotoFacts] = [:]
            for page in pages {
                facts.merge(Doc.mediaFacts(page)) { a, _ in a }
                out.told.merge(Doc.photoRatios(page)) { a, _ in a }
            }
            for m in media where facts[m.id]?.look != .sticker && (!key.favoritesOnly || facts[m.id]?.favorite == true) {
                guard seen.insert(m.id).inserted else { continue }
                let (day, at) = PhotoInfo.shotAt(facts: facts[m.id], card: card)
                if let range, day < range.0 || day > range.1 { continue }
                out.facts[m.id] = facts[m.id]
                placed.append((Item(media: m, card: card), day, at, placed.count))
            }
        }
        placed.sort { a, b in
            if a.day != b.day { return a.day > b.day }
            if a.at != b.at { return a.at > b.at }
            return a.order < b.order
        }
        var dayOf: [String: String] = [:]
        for p in placed {
            if out.days.last?.day != p.day { out.days.append(Day(day: p.day)) }
            out.days[out.days.count - 1].items.append(p.item)
            dayOf[p.item.id] = p.day
        }
        out.all = placed.map(\.item)
        let facts = out.facts
        if !searching, !key.filter.isFiltered, !key.favoritesOnly {
            out.memories = PhotoMemories.buildOnThisDay(
                items: out.all,
                today: key.today,
                dayOf: { dayOf[$0.id] ?? "" },
                isVideo: isVideo,
                isFavorite: { facts[$0.id]?.favorite == true }
            ) + PhotoMemories.buildTrips(
                items: out.all, today: key.today, shotAt: { PhotoInfo.shotAt(facts: facts[$0.id], card: $0.card) },
                placeOf: { model.place(ofPhoto: $0.id, facts: facts[$0.id]) }, isVideo: isVideo, isFavorite: { facts[$0.id]?.favorite == true },
                idOf: \.id, gazetteer: PlaceNames.shared.towns
            )
        }
        let signatures = model.looks.signatures
        func shown(_ m: Doc.Media) -> String { Doc.displayPhotoId(m.id, facts: facts[m.id]) }
        for d in out.days.indices {
            out.days[d].slots = PhotoStacks.groupDay(
                items: out.days[d].items,
                enabled: key.stacks && !key.favoritesOnly && key.kind != .videos,
                idOf: \.id,
                factsOf: { facts[$0.id] },
                isVideo: isVideo,
                unstacked: key.unstacked,
                topPicks: key.topPicks,
                visuallySimilar: { a, b in PhotoStacks.looksAlike(shown(a.media), shown(b.media), signatures: signatures) }
            )
            for slot in out.days[d].slots {
                out.railKeys.append(out.days[d].day)
                out.railIds.append(slot.id)
            }
        }
        out.count = countLine(EntryAttachments.mediaCount(out.all.map(\.media)), entries: Set(out.all.map(\.card.id)).count)
        return out
    }
}

/// Every photo and video in the journal's entries, as the web app's Photos page: whole, in rows that fill the width
/// under the day each entry was written, a day beside the one before when it fits; a count of them over it; opening
/// full screen to page through them all; picked to share, with a menu to open their entry or share it by a public link.
/// A switch shows them all, the photos alone or the videos alone, and the journal's filters narrow it.
struct PhotosPage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    enum Kind: String, CaseIterable { case all = "All", photos = "Photos", videos = "Videos" }
    @State private var kind = Kind.all
    @State private var favoritesOnly = false
    @State private var filter: StreamFilter
    @State private var datesFrom: String? = nil
    @State private var viewing: String?
    @State private var picked: Set<String> = []
    @State private var sharing: [URL] = []
    @State private var rail = RailPlace()
    @State private var position = ScrollPosition()
    @State private var scrolledAway = false
    /// The stretch of the page near what's in view, in the scrolled content's points: only photos in it are drawn,
    /// as the web's, since thousands at once each load and decode their picture. It moves in steps of half a screen.
    @State private var near: ClosedRange<CGFloat> = 0...2000
    /// The days drawn, by place, whose photos taken moments apart are looked at to see whether they're one shot retaken,
    /// as the web's, since a library holds thousands.
    @State private var nearDays: [Int] = []
    @State private var shelf = PhotoShelf()
    @State private var query = ""
    @State private var searching = false
    @State private var semanticHits: Set<String> = []
    @State private var addingMedia = false
    @State private var addingPicked: [PhotosPickerItem] = []
    @State private var importingLibrary = false
    @State private var selectedPersonId: String? = nil

    init(initialFilter: StreamFilter = StreamFilter(across: true)) {
        _filter = State(initialValue: initialFilter)
    }

    private var inSpace: String? { !filter.across ? filter.vaultId : nil }
    private var canUpload: Bool {
        guard let vid = inSpace, let v = model.vault(vid) else { return false }
        return !model.viewOnly && isWriteOrImportTarget(v, lockedVaults: model.lockedVaults)
    }

    struct Item: Identifiable, Hashable {
        var media: Doc.Media
        var card: Card
        var id: String { media.id }
    }

    private struct PeopleContext {
        let visible: [PersonSummary]
        let hidden: [PersonSummary]
        let selectedPhotoIds: Set<String>
        let queryPhotoIds: Set<String>

        var hasAny: Bool { !visible.isEmpty || !hidden.isEmpty }
    }

    private func peopleContext(query: String) -> PeopleContext {
        let allPeople = model.people.visiblePeople(allowed: window.peopleVaultIds(for: filter, in: model), includeHidden: true)
        let visible = allPeople.filter { !$0.hidden }
        let hidden = allPeople.filter(\.hidden)
        let selectedPhotoIds: Set<String>
        if let pid = selectedPersonId, let match = allPeople.first(where: { $0.id == pid }) {
            selectedPhotoIds = Set(match.photoIds)
        } else {
            selectedPhotoIds = []
        }
        let queryPhotoIds = query.isEmpty ? [] : PhotoPeople.photosMatchingPersonQuery(in: allPeople, query: query)
        return PeopleContext(
            visible: visible,
            hidden: hidden,
            selectedPhotoIds: selectedPhotoIds,
            queryPhotoIds: queryPhotoIds
        )
    }

    private func emptyStateCopy(query: String) -> (title: String, description: String) {
        if !query.isEmpty {
            return ("No photos here have “\(query)”", "Try other words.")
        }
        if selectedPersonId != nil {
            return ("No photos of this person here", "Clear the person filter or change filters above.")
        }
        if favoritesOnly {
            return ("No favorited photos here yet", "Star any photo from its viewer or menu.")
        }
        if filter.isNarrowed || kind != .all {
            return ("No photos here match", "Take a filter off above, or pick another.")
        }
        return ("No photos yet", "Add one to an entry with the photo button\(canUpload ? ", or here" : "").")
    }

    private func emptyStateView(query: String) -> some View {
        let copy = emptyStateCopy(query: query)
        return ContentUnavailableView {
            Label(copy.title, systemImage: "photo")
        } description: {
            Text(copy.description)
        } actions: {
            if selectedPersonId != nil {
                Button("Show all photos") { selectedPersonId = nil }
                    .prominentOnAccent()
            } else if canUpload && query.isEmpty && !filter.isNarrowed && kind == .all && !favoritesOnly {
                HStack(spacing: 10) {
                    Button("Add photos or videos") { addingMedia = true }
                        .prominentOnAccent()
                    Button("Import photo library…") { importingLibrary = true }
                        .buttonStyle(.bordered)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        // Asked here too, as what they find may be ready only later, and the page is drawn again then.
        let _ = model.textSearchHits(q)
        let _ = model.photoTextMatches(q)
        let _ = model.index
        let people = peopleContext(query: q)
        let prefs = DisplayPrefs.shared
        let shown = shelf.content(PhotoShelf.Key(
            index: model.indexVersion, filter: window.scoped(filter, in: model), today: model.today, sharedInto: model.sharedInto, kind: kind,
            favoritesOnly: favoritesOnly, query: q, search: q.isEmpty ? 0 : model.searchVersion, photoText: q.isEmpty ? 0 : model.photoTextVersion,
            semantic: q.isEmpty ? [] : semanticHits, stacks: prefs.photoStacks, unstacked: prefs.unstackedPhotoStacks, topPicks: prefs.photoStackTopPicks,
            looks: prefs.photoStacks ? model.looks.version : 0, places: model.photoPlaces, towns: PlaceNames.shared.ready != nil,
            personId: selectedPersonId, selectedPersonPhotoIds: people.selectedPhotoIds, queryPersonPhotoIds: people.queryPhotoIds,
            sensitiveSignature: model.vaults.compactMap { v in
                guard let s = v.chat?.feed?.sensitiveSources, !s.isEmpty else { return nil }
                return "\(v.id):\(s.joined(separator: ","))"
            }
        ), model: model)
        let all = shown.all
        let pageTitle = inSpace.flatMap { model.vault($0)?.name } ?? "Photos"
        VStack(spacing: 0) {
            LibraryFilterRow(filter: $filter, mode: .photos, space: filter.vaultId == nil || filter.across, leadOn: kind != .all || favoritesOnly || selectedPersonId != nil, onClear: { kind = .all; favoritesOnly = false; selectedPersonId = nil }) {
                HStack(spacing: 6) {
                    PickMenuChip(title: "Type", label: kind == .all ? "Type" : kind.rawValue, isSet: kind != .all) {
                        [
                            FilterPickItem(id: "any", label: "Any type", checked: kind == .all) { kind = .all },
                            FilterPickItem(id: "photos", label: "Photos", icon: "photo", checked: kind == .photos) { kind = .photos },
                            FilterPickItem(id: "videos", label: "Videos", icon: "video", checked: kind == .videos) { kind = .videos },
                        ]
                    }
                    Button { favoritesOnly.toggle() } label: {
                        HStack(spacing: 4) {
                            Image(systemName: favoritesOnly ? "star.fill" : "star").font(.caption)
                            Text("Favorites")
                        }
                        .font(.subheadline.weight(favoritesOnly ? .medium : .regular))
                        .padding(.horizontal, 10)
                        .frame(minHeight: 28)
                        .background(Capsule().fill(favoritesOnly ? Theme.accentSoft : Theme.sunken))
                        .foregroundStyle(favoritesOnly ? Theme.text : Theme.muted)
                    }
                    .buttonStyle(.plain)
                }
            }
            if all.isEmpty {
                emptyStateView(query: q)
            } else {
                ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        if !shown.memories.isEmpty {
                            memoriesStrip(shown.memories)
                        }
                        if people.hasAny {
                            PeopleStripView(people: people.visible, hiddenPeople: people.hidden, selectedPersonId: $selectedPersonId)
                        }
                        Text(shown.count)
                            .font(.subheadline).foregroundStyle(Theme.muted)
                        PhotoCanvas(days: shown.days, layout: shelf.layout, rail: rail, railIds: shown.railIds, near: near, nearDays: { nearDays = $0 }, head: dayHead) { slot in
                            tile(slot.top, facts: shown.facts[slot.top.id], stackSlot: slot.items.count > 1 ? slot : nil)
                        }
                    }
                    .padding(16)
                    .padding(.bottom, 56)
                    .coordinateSpace(.named(RailPlace.space))
                }
                .onScrollGeometryChange(for: ClosedRange<CGFloat>.self, of: PhotoCanvasRange.of) { _, range in near = range }
                .onScrollGeometryChange(for: Bool.self, of: { $0.contentOffset.y > 260 }) { _, away in scrolledAway = away }
                .task(id: LookFor(days: DisplayPrefs.shared.photoStacks ? nearDays : [], count: all.count)) {
                    let wanted = PhotoShelf.bursts(shown, days: DisplayPrefs.shared.photoStacks ? nearDays : [])
                    if !wanted.isEmpty { await model.looks.look(wanted, model: model) }
                }
                // Each photo by the day it was taken, as the web's.
                .pageRail(keys: shown.railKeys, ids: shown.railIds,
                    name: { DateKey.relativeDay($0, today: model.today) }, place: rail, position: $position, proxy: proxy, keep: "\(model.accountId) photos")
                .overlay(alignment: .bottomTrailing) {
                    if shown.railIds.count > 20 && scrolledAway {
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
        .macSerifTitle(pageTitle, inlineOnIOS: true)
        .pageSearchBar(isPresented: $searching, when: picked.isEmpty, query: $query, placeholder: "Search \(pageTitle)")
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if !picked.isEmpty {
                    let chosen = all.filter { picked.contains($0.id) }
                    let editable = chosen.filter { model.canEdit($0.card) }
                    let allStarred = !editable.isEmpty && editable.allSatisfy { shown.facts[$0.id]?.favorite == true }
                    let trashable = Array(Set(chosen.filter { MediaEntry.isPureMedia($0.card) && model.canManage($0.card) }.map(\.card.id)))
                    Text("\(picked.count) picked")
                    if !editable.isEmpty {
                        Button {
                            model.setMediaFavorites(editable.map { ($0.card.id, $0.id) }, on: !allStarred)
                            picked = []
                        } label: {
                            Label(allStarred ? "Unfavorite" : "Favorite", systemImage: allStarred ? "star.slash" : "star")
                        }
                    }
                    Button("Share…") { Task { await prepareShare(all) } }
                    if !trashable.isEmpty {
                        Button(role: .destructive) {
                            model.trash(trashable)
                            picked = []
                        } label: {
                            Label("Trash", systemImage: "trash")
                        }
                    }
                    Button("Done") { picked = [] }
                } else {
                    if canUpload {
                        Button { addingMedia = true } label: { Label("Add photos or videos", systemImage: "plus") }
                    }
                    if !searching {
                        Button { searching = true } label: { Label("Search", systemImage: "magnifyingglass") }
                            .keyboardShortcut("/", modifiers: [])
                    }
                    if let vaultId = inSpace {
                        SpaceMenuButton(vaultId: vaultId)
                    }
                }
                PhoneTail()
            }
        }
        .placesPhoneTail()
        .onAppear {
            if let pending = window.pendingPhotosQuery, !pending.isEmpty {
                query = pending
                searching = true
                window.pendingPhotosQuery = nil
            }
            if let pid = window.pendingPhotosPersonId {
                selectedPersonId = pid
                window.pendingPhotosPersonId = nil
            }
        }
        .onChange(of: window.pendingPhotosQuery) { _, next in
            if let next, !next.isEmpty {
                query = next
                searching = true
                window.pendingPhotosQuery = nil
            }
        }
        .onChange(of: window.pendingPhotosPersonId) { _, next in
            if let next {
                selectedPersonId = next
                window.pendingPhotosPersonId = nil
            }
        }
        .task(id: query) {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.count < 2 {
                semanticHits = []
                return
            }
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            semanticHits = await model.searchSemanticPhotos(trimmed, vaultId: inSpace)
        }
        .photosPicker(isPresented: $addingMedia, selection: $addingPicked, matching: .any(of: [.images, .videos]))
        .sheet(isPresented: $importingLibrary) {
            PhotoLibraryImportSheet(initialVaultId: inSpace)
        }
        .onChange(of: addingPicked) { _, items in
            guard !items.isEmpty, let vid = inSpace else { return }
            addingPicked = []
            Task {
                var ready: [(kind: String, node: JSONValue, caption: String)] = []
                for item in items {
                    guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
                    let isVideo = item.supportedContentTypes.contains { $0.conforms(to: .movie) }
                    let type = item.supportedContentTypes.first { $0.conforms(to: isVideo ? .movie : .image) }
                    do {
                        if isVideo {
                            let ext = type?.preferredFilenameExtension ?? "mov"
                            let mime = type?.preferredMIMEType ?? "video/quicktime"
                            let node = try await Attachments.shared.addVideo(data, name: "Video.\(ext)", mime: mime, vaultId: vid, model: model)
                            ready.append(("video", node, ""))
                        } else {
                            let node = try await Attachments.shared.addPhoto(data, vaultId: vid, model: model)
                            ready.append(("photo", node, ""))
                        }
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
        .dropDestination(for: URL.self) { urls, _ in
            guard canUpload, let vid = inSpace, !urls.isEmpty else { return false }
            struct DroppedVisual {
                let data: Data
                let name: String
                let mime: String
                let isImage: Bool
                let isVideo: Bool
            }
            Task {
                var loaded: [DroppedVisual] = []
                for url in urls {
                    let type = UTType(filenameExtension: url.pathExtension)
                    let isVideo = type?.conforms(to: .movie) == true
                    let isImage = type?.conforms(to: .image) == true && type?.conforms(to: .svg) != true
                    guard isVideo || isImage else { continue }
                    let data = await Task.detached { () -> Data? in
                        let scoped = url.startAccessingSecurityScopedResource()
                        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                        return try? Data(contentsOf: url)
                    }.value
                    guard let data else { continue }
                    let mime = type?.preferredMIMEType ?? (isVideo ? "video/mp4" : "image/jpeg")
                    loaded.append(DroppedVisual(data: data, name: url.lastPathComponent, mime: mime, isImage: isImage, isVideo: isVideo))
                }
                let paired = MotionPhoto.pairLivePhotos(loaded, nameOf: \.name, isImage: \.isImage, isVideo: \.isVideo, sizeOf: { $0.data.count })
                var ready: [(kind: String, node: JSONValue, caption: String)] = []
                for entry in paired {
                    let item = entry.item
                    let motion = entry.motion.map { ($0.data, $0.mime) }
                    do {
                        if item.isVideo {
                            let node = try await Attachments.shared.addVideo(item.data, name: item.name, mime: item.mime, vaultId: vid, model: model)
                            ready.append(("video", node, ""))
                        } else {
                            let node = try await Attachments.shared.addPhoto(item.data, vaultId: vid, model: model, fileName: item.name, motionVideo: motion)
                            ready.append(("photo", node, ""))
                        }
                    } catch {
                        model.say(error.localizedDescription)
                    }
                }
                if !ready.isEmpty {
                    let ids = await model.savePureMedia(items: ready, vaultId: vid, tags: filter.tagId.map { [$0] } ?? [])
                    if !ids.isEmpty { await Attachments.shared.tellKept(ready.map(\.node), vaultId: vid, model: model, sent: true) }
                }
            }
            return true
        }
        .sheet(id: $datesFrom) { day in DatesDialog(filter: $filter, startDay: day) }
        .onChange(of: viewing) { _, start in
            guard let start else { return }
            var entries: [String: (card: String, day: String)] = [:]
            for item in all { entries[item.id] = (item.card.id, Stream.entryDay(item.card)) }
            window.viewer = ViewerRequest(media: all.map(\.media), start: start, vaultId: all.first { $0.id == start }?.card.vaultId ?? "", entries: entries)
            viewing = nil
        }
        .sheet(isPresented: Binding(get: { !sharing.isEmpty }, set: { if !$0 { sharing = [] } })) {
            VStack(spacing: 16) {
                Text("\(sharing.count) ready to share").font(.headline)
                ShareLink(items: sharing) { Label("Share", systemImage: "square.and.arrow.up") }.prominentOnAccent()
                Button("Done") { sharing = [] }
            }
            .padding(24)
        }
    }

    private func dayHead(_ day: PhotoShelf.Day) -> some View {
        let ids = day.items.map(\.id)
        let all = ids.allSatisfy(picked.contains)
        return HStack(spacing: 6) {
            if !picked.isEmpty {
                Button { if all { picked.subtract(ids) } else { picked.formUnion(ids) } } label: {
                    Image(systemName: all ? "checkmark.circle.fill" : "circle").foregroundStyle(all ? Theme.accent : Theme.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(all ? "Unpick this day" : "Pick this day")
            }
            Button { datesFrom = day.day } label: {
                Text(DateKey.relativeDay(day.day, today: model.today)).font(.system(size: 15, weight: .semibold)).foregroundStyle(Theme.text).lineLimit(1)
            }
            .buttonStyle(.plain)
        }
        .padding(.bottom, 8)
        .contextMenu { Button(all ? "Unpick this day" : "Pick this day") { if all { picked.subtract(ids) } else { picked.formUnion(ids) } } }
    }

    private func memoriesStrip(_ memories: [PhotoMemory<Item>]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(memories) { mem in
                    let coverFacts = Doc.mediaFacts(in: mem.cover.card, id: mem.cover.id)
                    Button {
                        var entries: [String: (card: String, day: String)] = [:]
                        for it in mem.items { entries[it.id] = (it.card.id, Stream.entryDay(it.card)) }
                        window.viewer = ViewerRequest(
                            media: mem.items.map(\.media),
                            start: mem.cover.id,
                            vaultId: mem.cover.card.vaultId,
                            entries: entries
                        )
                    } label: {
                        ZStack(alignment: .bottomLeading) {
                            ShapedFill(media: mem.cover.media, facts: coverFacts, vaultId: mem.cover.card.vaultId)
                                .frame(width: 170, height: 120)
                                .clipped()
                            LinearGradient(colors: [.clear, .black.opacity(0.72)], startPoint: .center, endPoint: .bottom)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(mem.title).font(.subheadline.weight(.semibold)).foregroundStyle(.white).lineLimit(1)
                                Text(mem.subtitle).font(.caption2).foregroundStyle(.white.opacity(0.85)).lineLimit(2).multilineTextAlignment(.leading)
                            }
                            .padding(10)
                        }
                        .frame(width: 170, height: 120)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.bottom, 6)
        }
    }

    private func tile(_ item: Item, facts: PhotoFacts?, stackSlot: PhotoStackSlot<Item>? = nil) -> some View {
        let isFav = facts?.favorite == true
        let isPicked = picked.contains(item.id)
        let activateTile: () -> Void = {
            if !picked.isEmpty {
                toggle(item.id)
            } else if let slot = stackSlot {
                var entries: [String: (card: String, day: String)] = [:]
                for it in slot.items { entries[it.id] = (it.card.id, Stream.entryDay(it.card)) }
                window.viewer = ViewerRequest(
                    media: slot.items.map(\.media),
                    start: slot.top.id,
                    vaultId: slot.top.card.vaultId,
                    entries: entries,
                    stackKey: slot.stackKey
                )
            } else {
                viewing = item.id
            }
        }
        let tileLabel: String = {
            let count = stackSlot?.items.count ?? 1
            let what = count > 1 ? "Photo stack of \(count) shots" : item.media.spokenName(facts)
            return "\(what) in \(item.card.displayTitle)" + (isFav ? ", favorite" : "")
        }()
        return ShapedFill(media: item.media, facts: facts, vaultId: item.card.vaultId)
            .overlay(alignment: .topLeading) {
                if !picked.isEmpty {
                    Image(systemName: isPicked ? "checkmark.circle.fill" : "circle")
                        .font(.title3).foregroundStyle(.white, Theme.accent).shadow(radius: 2).padding(6)
                } else if let slot = stackSlot {
                    HStack(spacing: 3) {
                        Image(systemName: "square.stack.fill").imageScale(.small)
                        Text("\(slot.items.count)").monospacedDigit()
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 6).padding(.vertical, 3)
                    .background(Capsule().fill(.black.opacity(0.6)))
                    .padding(6)
                }
            }
            .overlay(alignment: .bottomLeading) {
                if isFav { FavoriteMark() }
            }
            .overlay { if isPicked { RoundedRectangle(cornerRadius: 6).strokeBorder(Theme.accent, lineWidth: 3) } }
            .contentShape(Rectangle())
            .onTapGesture(perform: activateTile)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(tileLabel)
            .accessibilityAddTraits(isPicked ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction { activateTile() }
            .modifier(PickOnCommandClick { toggle(item.id) })
            .contextMenu { PhotoItemMenu(item: item) }
    }

    private func toggle(_ id: String) {
        if picked.contains(id) { picked.remove(id) } else { picked.insert(id) }
    }

    /// The picked photos in files of their own, to share or save.
    private func prepareShare(_ all: [Item]) async {
        var urls: [URL] = []
        for item in all where picked.contains(item.id) {
            let name: String =
                switch item.media {
                case .photo(let id): "Photo \(id.prefix(8)).jpg"
                case .video(let f): f.name
                }
            if let url = await Attachments.shared.fileURL(item.id, name: name, model: model) { urls.append(url) }
        }
        sharing = urls
    }
}

/// Days of photos laid out in rows that fill the width (`PhotoLayout`), for the Photos page and the Map's photos. Only
/// those near what's in view are drawn. The scrolled content it's in is `RailPlace.space`.
struct PhotoCanvas<Head: View, Tile: View>: View {
    let days: [PhotoShelf.Day]
    let layout: (CGFloat) -> PhotoShelf.Laid
    let rail: RailPlace
    let railIds: [String]
    let near: ClosedRange<CGFloat>
    /// Told which days (by place in `days`) are drawn, as they change.
    var nearDays: (([Int]) -> Void)? = nil
    @ViewBuilder let head: (PhotoShelf.Day) -> Head
    @ViewBuilder let tile: (PhotoStackSlot<PhotosPage.Item>) -> Tile
    /// Where it starts in the scrolled content.
    @State private var top: CGFloat = 0

    var body: some View {
        GeometryReader { geo in
            let laid = layout(geo.size.width)
            ZStack(alignment: .topLeading) {
                ForEach(Array(days.enumerated()), id: \.element.day) { d, day in
                    let place = laid.heads[d]
                    let boxes = laid.tiles[d]
                    let foot = boxes.reduce(place.y + place.h) { max($0, $1.y + $1.h) }
                    if top + foot >= near.lowerBound && top + place.y <= near.upperBound {
                        head(day).frame(width: place.w, height: place.h, alignment: .bottomLeading).offset(x: place.x, y: place.y)
                        ForEach(Array(day.slots.enumerated()), id: \.element.id) { i, slot in
                            let box = boxes[i]
                            if top + box.y + box.h >= near.lowerBound && top + box.y <= near.upperBound {
                                tile(slot).frame(width: box.w, height: box.h).offset(x: box.x, y: box.y)
                            }
                        }
                    }
                }
            }
            .preference(key: HeightKey.self, value: laid.height)
            .task(id: nearDays == nil ? [] : drawn(laid)) { nearDays?(drawn(laid)) }
            // Where each photo is, for the rail: laid out here, so known without drawing it.
            .onGeometryChange(for: [CGFloat].self) { g in
                // Again when the photos are laid out anew, though the frame stays.
                let f = g.frame(in: .named(RailPlace.space))
                return [f.minX, f.minY, laid.height, CGFloat(railIds.count)]
            } action: { at in
                top = at[1]
                var rows: [String: CGRect] = [:]
                for (d, day) in days.enumerated() where d < laid.tiles.count {
                    for (i, slot) in day.slots.enumerated() where i < laid.tiles[d].count {
                        let b = laid.tiles[d][i]
                        rows[slot.id] = CGRect(x: at[0] + b.x, y: at[1] + b.y, width: b.w, height: b.h)
                    }
                }
                rail.rows = rows
            }
        }
        .modifier(FitHeight())
    }

    /// The days near what's in view, by place.
    private func drawn(_ laid: PhotoShelf.Laid) -> [Int] {
        days.indices.filter { d in
            guard d < laid.heads.count else { return false }
            let place = laid.heads[d]
            let foot = laid.tiles[d].reduce(place.y + place.h) { max($0, $1.y + $1.h) }
            return top + foot >= near.lowerBound && top + place.y <= near.upperBound
        }
    }
}

/// Which days' photos to look at, and for how many photos, so the looking starts again as either changes.
private struct LookFor: Equatable {
    let days: [Int]
    let count: Int
}

/// The stretch of a scrolled page whose photos are drawn: a screen and a half either side of what's in view, moving in
/// steps of half a screen.
enum PhotoCanvasRange {
    static func of(_ g: ScrollGeometry) -> ClosedRange<CGFloat> {
        let screen = max(1, g.containerSize.height)
        let step = max(200, screen / 2)
        let from = ((g.contentOffset.y - screen * 1.5) / step).rounded(.down) * step
        let to = ((g.contentOffset.y + screen * 2.5) / step).rounded(.up) * step
        return from...to
    }
}

/// The star on a favorite's tile.
struct FavoriteMark: View {
    var body: some View {
        Image(systemName: "star.fill").font(.caption.weight(.semibold)).foregroundStyle(.yellow).shadow(color: .black.opacity(0.6), radius: 2).padding(6)
    }
}

extension Doc.Media {
    /// What a screen reader calls it.
    func spokenName(_ facts: PhotoFacts?) -> String {
        if let look = facts?.look { return look.displayName }
        if case .video = self { return "Video" }
        return "Photo"
    }
}

extension View {
    /// Something drawn and tapped, as one button with a name to a screen reader.
    func spokenButton(_ name: String, picked: Bool = false) -> some View {
        accessibilityElement(children: .ignore)
            .accessibilityLabel(name)
            .accessibilityAddTraits(picked ? [.isButton, .isSelected] : .isButton)
    }
}

/// A photo or a video's still filling its tile, which is cut to its shape; its shape kept once it's seen.
struct ShapedFill: View {
    @Environment(AppModel.self) private var model
    let media: Doc.Media
    var facts: PhotoFacts? = nil
    let vaultId: String
    var cornerRadius: CGFloat = 6
    var isVideoPlaceholder: Bool = false
    @State private var image: PlatformImage?

    private var showsVideoIcon: Bool {
        if isVideoPlaceholder { return true }
        if case .video = media { return true }
        return false
    }

    var body: some View {
        // Overlay `scaledToFill()` on `Theme.sunken` and clip so wide images never push the container wider than its tile.
        Theme.sunken
            .overlay {
                if let image {
                    Image(platform: image).resizable().scaledToFill()
                } else {
                    Image(systemName: showsVideoIcon ? "film" : "photo").foregroundStyle(Theme.muted)
                }
            }
            .clipped()
            .overlay(alignment: .topTrailing) {
                if case .video(let f) = media { VideoMark(duration: f.duration) }
                else if facts?.livePhotoMotion != nil { LiveBadge() }
            }
            .clipShape(RoundedRectangle(cornerRadius: cornerRadius))
        .task(id: "\(media.id):\(facts?.edited ?? "")") {
            let id: String =
                switch media {
                case .photo(let id): Doc.displayPhotoId(id, facts: facts)
                case .video(let file): file.poster ?? Doc.posterId(file.id)
                }
            image = await Attachments.shared.thumbnail(id, pixels: 800, model: model)
            if let image, image.size.height > 0 {
                let vault = model.vault(vaultId)
                let persist = vault.map { !$0.isPrivate && !$0.isEncrypted && !$0.hidden } ?? false
                PhotoShapes.shared.keep(media.id, Double(image.size.width / image.size.height), persist: persist)
            }
        }
    }
}

struct HeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

/// Gives a GeometryReader the height its content reports, so a laid-out canvas scrolls.
struct FitHeight: ViewModifier {
    @State private var height: CGFloat = 200
    func body(content: Content) -> some View {
        content.frame(height: height).onPreferenceChange(HeightKey.self) { height = max(1, $0) }
    }
}

/// A photo's or video's menu on the Photos page: open its entry, show it in the journal, copy it, share it by link.
struct PhotoItemMenu: View {
    let item: PhotosPage.Item

    var body: some View {
        PhotoMenu(id: item.id, card: item.card)
        PublicLinkMenu(id: item.id, vaultId: item.card.vaultId)
    }
}

/// Share via public link: shares the photo, video or file from Google Drive so anyone with the link can open it,
/// and copies the link; once shared, Copy public link and Stop sharing link.
struct PublicLinkMenu: View {
    @Environment(AppModel.self) private var model
    let id: String
    let vaultId: String

    var body: some View {
        if model.vault(vaultId).map({ $0.role != .viewer && !$0.isEncrypted }) ?? false {
            Button("Share via public link") {
                Task {
                    switch await model.api.shareDriveLink(id) {
                    case .success(let url):
                        Clipboard.copy(url)
                        model.say("Public link copied")
                    case .failure(let error):
                        model.say(error.localizedDescription)
                    }
                }
            }
            Button("Stop sharing link") {
                Task { model.say(await model.api.stopDriveLink(id) ? "No longer shared by link" : "That didn't work. Try again.") }
            }
        }
    }
}
