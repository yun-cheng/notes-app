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
    static func of(_ model: AppModel, _ filter: StreamFilter, once: Bool, take: (Card) -> [T]) -> [HeldDay<T>] {
        var f = model.scoped(filter)
        f.sort = .newest
        let cards = Stream.items(model.index, f, today: model.today, sharedInto: model.sharedInto).map(\.card)
            .sorted { $0.createdAt != $1.createdAt ? $0.createdAt > $1.createdAt : $0.id < $1.id }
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

    /// Photos and videos grouped and filtered by their date taken (`PhotoInfo.shotAt`), newest first, matching `photos.ts`.
    @MainActor
    static func photoDays(_ model: AppModel, _ filter: StreamFilter, take: (Card) -> [Doc.Media]) -> [HeldDay<Doc.Media>] {
        var f = model.scoped(filter)
        let range = f.when.map { Stream.whenRange($0, today: model.today) }
        f.when = nil
        f.sort = .newest
        let cards = Stream.items(model.index, f, today: model.today, sharedInto: model.sharedInto).map(\.card)
            .sorted { $0.createdAt != $1.createdAt ? $0.createdAt > $1.createdAt : $0.id < $1.id }
        var seen = Set<String>()
        var placed: [(item: Doc.Media, card: Card, day: String, at: Int64, order: Int)] = []
        var order = 0
        for card in cards {
            var mine = Set<String>()
            let found = take(card).filter { !seen.contains($0.id) && mine.insert($0.id).inserted }
            guard !found.isEmpty else { continue }
            var factsMap: [String: PhotoFacts] = [:]
            for page in [card.content] + card.morePages {
                for (k, v) in Doc.mediaFacts(page) where factsMap[k] == nil { factsMap[k] = v }
            }
            for media in found {
                seen.insert(media.id)
                let (day, at) = PhotoInfo.shotAt(facts: factsMap[media.id], card: card)
                if let range, day < range.0 || day > range.1 { continue }
                placed.append((media, card, day, at, order))
                order += 1
            }
        }
        placed.sort { a, b in
            if a.day != b.day { return a.day > b.day }
            if a.at != b.at { return a.at > b.at }
            return a.order < b.order
        }
        var days: [HeldDay<Doc.Media>] = []
        for p in placed {
            if days.last?.day != p.day { days.append(HeldDay<Doc.Media>(day: p.day, items: [])) }
            days[days.count - 1].items.append((p.item, p.card))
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

/// A switch of a few choices, as the web's `segmented` row in the filter bar.
struct Segmented<V: Hashable>: View {
    let options: [(V, String)]
    @Binding var value: V

    var body: some View {
        HStack(spacing: 0) {
            ForEach(options, id: \.0) { v, label in
                Button { value = v } label: {
                    Text(label).font(.subheadline).padding(.horizontal, 12).frame(minHeight: 30)
                        .background(Capsule().fill(value == v ? Theme.surface : .clear))
                        .foregroundStyle(value == v ? Theme.text : Theme.muted)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(3)
        .background(Capsule().fill(Theme.sunken))
    }
}

/// "17 photos and 2 videos, in 12 entries", "3 links, in 2 entries".
func countLine(_ what: String, entries: Int) -> String {
    "\(what), in \(entries == 1 ? "1 entry" : "\(entries) entries")"
}

/// Each photo's width over its height, once it's been shown, kept on this device, so the Photos page lays out at once
/// next time, as the web keeps them.
@MainActor
@Observable
final class PhotoShapes {
    static let shared = PhotoShapes()
    private(set) var ratios: [String: Double] = (UserDefaults.standard.dictionary(forKey: "photoShapes") as? [String: Double]) ?? [:]

    func keep(_ id: String, _ ratio: Double) {
        guard ratio.isFinite, ratio > 0, abs((ratios[id] ?? 1) - ratio) >= 0.01 else { return }
        ratios[id] = ratio
        if ratios.count > 3000 { ratios = Dictionary(uniqueKeysWithValues: ratios.prefix(2000).map { ($0.key, $0.value) }) }
        UserDefaults.standard.set(ratios, forKey: "photoShapes")
    }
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

/// Every photo and video in the journal's entries, as the web app's Photos page: whole, in rows that fill the width
/// under the day each entry was written, a day beside the one before when it fits; a count of them over it; opening
/// full screen to page through them all; picked to share, with a menu to open their entry or share it by a public link.
/// A switch shows them all, the photos alone or the videos alone, and the journal's filters narrow it.
struct PhotosPage: View {
    @Environment(AppModel.self) private var model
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
    /// The stretch of the page near what's in view, in the scrolled content's points: only photos in it are drawn,
    /// as the web's, since thousands at once each load and decode their picture. It moves in steps of half a screen.
    @State private var near: ClosedRange<CGFloat> = 0...2000
    /// Where the photos' canvas starts in the scrolled content, under the count line.
    @State private var canvasTop: CGFloat = 0
    @State private var query = ""
    @State private var searching = false
    @State private var semanticHits: Set<String> = []
    @State private var addingMedia = false
    @State private var addingPicked: [PhotosPickerItem] = []

    init(initialFilter: StreamFilter = StreamFilter(across: true)) {
        _filter = State(initialValue: initialFilter)
    }

    private var inSpace: String? { !filter.across ? filter.vaultId : nil }
    private var canUpload: Bool {
        guard let vid = inSpace, let v = model.vault(vid) else { return false }
        return !model.lockedVaults.contains(vid) && v.withheld != true && !model.viewOnly && v.canPost
    }

    struct Item: Identifiable, Hashable {
        var media: Doc.Media
        var card: Card
        var id: String { media.id }
    }

    /// Each photo's shape as its entry says it, by ID (`Doc.photoRatios`), each entry read once.
    static func told(_ items: [(Doc.Media, Card)]) -> [String: Double] {
        var told: [String: Double] = [:]
        var read: Set<String> = []
        for (media, card) in items {
            guard case .photo = media, told[media.id] == nil, read.insert(card.id).inserted else { continue }
            for page in [card.content] + card.morePages { told.merge(Doc.photoRatios(page)) { a, _ in a } }
        }
        return told
    }

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        let hits = q.isEmpty ? nil : Set(model.textSearchHits(q).map(\.card.id))
        let vision = model.photoVision
        let semantic = q.isEmpty ? Set<String>() : semanticHits
        let days = HeldDay<Doc.Media>.photoDays(model, filter) { card in
            let cardHit = hits == nil || hits!.contains(card.id)
            return ([card.content] + card.morePages).flatMap(Doc.media).filter { m in
                switch (kind, m) {
                case (.photos, .video), (.videos, .photo): return false
                default: break
                }
                if favoritesOnly && Doc.mediaFacts(in: card, id: m.id)?.favorite != true { return false }
                if let _ = hits {
                    if !cardHit && !PhotoVision.matches(vision[m.id], query: q) && !semantic.contains(m.id) {
                        return false
                    }
                }
                return true
            }
        }
        let all = days.flatMap { $0.items.map { Item(media: $0.item, card: $0.card) } }
        let memories: [PhotoMemory<Item>] = (q.isEmpty && !filter.isFiltered && !favoritesOnly)
            ? PhotoMemories.buildOnThisDay(
                items: all,
                today: model.today,
                dayOf: { PhotoInfo.shotAt(facts: Doc.mediaFacts(in: $0.card, id: $0.id), card: $0.card).day },
                isVideo: { if case .video = $0.media { return true } else { return false } },
                isFavorite: { Doc.mediaFacts(in: $0.card, id: $0.id)?.favorite == true }
            )
            : []
        let prefs = DisplayPrefs.shared
        let stackedDays: [(day: String, slots: [PhotoStackSlot<Item>])] = days.map { d in
            let dayItems = d.items.map { Item(media: $0.item, card: $0.card) }
            let slots = PhotoStacks.groupDay(
                items: dayItems,
                enabled: prefs.photoStacks && !favoritesOnly && kind != .videos,
                idOf: \.id,
                factsOf: { Doc.mediaFacts(in: $0.card, id: $0.id) },
                isVideo: { if case .video = $0.media { return true } else { return false } },
                unstacked: prefs.unstackedPhotoStacks,
                topPicks: prefs.photoStackTopPicks
            )
            return (d.day, slots)
        }
        let allSlots = stackedDays.flatMap(\.slots)
        let shapes = PhotoShapes.shared.ratios
        // What the entries say of their photos' shapes, for those not yet seen here.
        let told = Self.told(days.flatMap { $0.items.map { ($0.item, $0.card) } })
        let ratios = stackedDays.map { $0.slots.map { slot -> Double in
            let m = slot.top.media
            if let r = shapes[m.id] ?? told[m.id] { return r }
            if case .video(let f) = m, let w = f.width, let h = f.height, h > 0 { return w / h }
            return 1
        } }
        let pageTitle = inSpace.flatMap { model.vault($0)?.name } ?? "Photos"
        VStack(spacing: 0) {
            LibraryFilterRow(filter: $filter, mode: .photos, space: filter.vaultId == nil || filter.across, leadOn: kind != .all || favoritesOnly, onClear: { kind = .all; favoritesOnly = false }) {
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
            if searching { PageSearchField(query: $query, placeholder: "Search \(pageTitle)", close: { searching = false; query = "" }) }
            if all.isEmpty {
                ContentUnavailableView {
                    Label(
                        !q.isEmpty ? "No photos here have “\(q)”" : (favoritesOnly ? "No favorited photos here yet" : (filter.isFiltered || kind != .all ? "No photos here match" : "No photos yet")),
                        systemImage: "photo"
                    )
                } description: {
                    Text(!q.isEmpty ? "Try other words." : (favoritesOnly ? "Star any photo from its viewer or menu." : (filter.isFiltered || kind != .all ? "Take a filter off above, or pick another." : "Add one to an entry with the photo button, or upload directly here.")))
                } actions: {
                    if canUpload && q.isEmpty && !filter.isFiltered && kind == .all && !favoritesOnly {
                        Button("Add photos or videos") { addingMedia = true }
                            .buttonStyle(.borderedProminent)
                    }
                }
            } else {
                ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        if !memories.isEmpty {
                            memoriesStrip(memories)
                        }
                        Text(countLine(EntryAttachments.mediaCount(all.map(\.media)), entries: Set(all.map(\.card.id)).count))
                            .font(.subheadline).foregroundStyle(Theme.muted)
                        GeometryReader { geo in
                            let laid = PhotoLayout.layout(ratios, PhotoLayout.options(geo.size.width))
                            ZStack(alignment: .topLeading) {
                                ForEach(Array(stackedDays.enumerated()), id: \.element.day) { d, sday in
                                    let head = laid.heads[d]
                                    let boxes = laid.tiles[d]
                                    let foot = boxes.reduce(head.y + head.h) { max($0, $1.y + $1.h) }
                                    if canvasTop + foot >= near.lowerBound && canvasTop + head.y <= near.upperBound {
                                        dayHead(days[d]).frame(width: max(head.w, 120), height: head.h, alignment: .bottomLeading).offset(x: head.x, y: head.y)
                                        ForEach(Array(sday.slots.enumerated()), id: \.element.id) { i, slot in
                                            let box = boxes[i]
                                            if canvasTop + box.y + box.h >= near.lowerBound && canvasTop + box.y <= near.upperBound {
                                                tile(slot.top, stackSlot: slot.items.count > 1 ? slot : nil)
                                                    .frame(width: box.w, height: box.h)
                                                    .offset(x: box.x, y: box.y)
                                            }
                                        }
                                    }
                                }
                            }
                            .preference(key: HeightKey.self, value: laid.height)
                            // Where each photo is, for the rail: laid out here, so known without drawing it.
                            .onGeometryChange(for: [CGFloat].self) { g in
                                // Again when the photos are laid out anew, though the frame stays.
                                let f = g.frame(in: .named(RailPlace.space))
                                return [f.minX, f.minY, laid.height, CGFloat(allSlots.count)]
                            } action: { place in
                                let frame = CGPoint(x: place[0], y: place[1])
                                canvasTop = place[1]
                                var rows: [String: CGRect] = [:]
                                for (d, sday) in stackedDays.enumerated() {
                                    for (i, slot) in sday.slots.enumerated() where i < laid.tiles[d].count {
                                        let b = laid.tiles[d][i]
                                        rows[slot.id] = CGRect(x: frame.x + b.x, y: frame.y + b.y, width: b.w, height: b.h)
                                    }
                                }
                                rail.rows = rows
                            }
                        }
                        .modifier(FitHeight())
                    }
                    .padding(16)
                    .coordinateSpace(.named(RailPlace.space))
                }
                .onScrollGeometryChange(for: ClosedRange<CGFloat>.self) { g in
                    let screen = max(1, g.containerSize.height)
                    let step = max(200, screen / 2)
                    let from = ((g.contentOffset.y - screen * 1.5) / step).rounded(.down) * step
                    let to = ((g.contentOffset.y + screen * 2.5) / step).rounded(.up) * step
                    return from...to
                } action: { _, range in
                    near = range
                }
                // Each photo by the day it was taken, as the web's.
                .pageRail(keys: stackedDays.flatMap { d in d.slots.map { _ in d.day } }, ids: allSlots.map(\.id),
                    name: { DateKey.relativeDay($0, today: model.today) }, place: rail, position: $position, proxy: proxy, keep: "\(model.accountId) photos")
                .overlay(alignment: .bottomTrailing) {
                    if allSlots.count > 20 {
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
        .navigationTitle(pageTitle)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if !picked.isEmpty {
                    let chosen = all.filter { picked.contains($0.id) }
                    let editable = chosen.filter { model.canEdit($0.card) }
                    let allStarred = !editable.isEmpty && editable.allSatisfy { Doc.mediaFacts(in: $0.card, id: $0.id)?.favorite == true }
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
                    Button { searching.toggle(); if !searching { query = "" } } label: { Label("Search", systemImage: "magnifyingglass") }
                        .keyboardShortcut("/", modifiers: [])
                    if let vaultId = inSpace {
                        SpaceMenuButton(vaultId: vaultId)
                    }
                }
                PhoneTail()
            }
        }
        .placesPhoneTail()
        .onAppear {
            if let pending = model.pendingPhotosQuery, !pending.isEmpty {
                query = pending
                searching = true
                model.pendingPhotosQuery = nil
            }
        }
        .onChange(of: model.pendingPhotosQuery) { _, next in
            if let next, !next.isEmpty {
                query = next
                searching = true
                model.pendingPhotosQuery = nil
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
                    await model.savePureMedia(items: ready, vaultId: vid, tags: filter.tagId.map { [$0] } ?? [])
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
                    await model.savePureMedia(items: ready, vaultId: vid, tags: filter.tagId.map { [$0] } ?? [])
                }
            }
            return true
        }
        .sheet(id: $datesFrom) { day in DatesDialog(filter: $filter, startDay: day) }
        .onChange(of: viewing) { _, start in
            guard let start else { return }
            var entries: [String: (card: String, day: String)] = [:]
            for item in all { entries[item.id] = (item.card.id, Stream.entryDay(item.card)) }
            model.viewer = ViewerRequest(media: all.map(\.media), start: start, vaultId: all.first { $0.id == start }?.card.vaultId ?? "", entries: entries)
            viewing = nil
        }
        .sheet(isPresented: Binding(get: { !sharing.isEmpty }, set: { if !$0 { sharing = [] } })) {
            VStack(spacing: 16) {
                Text("\(sharing.count) ready to share").font(.headline)
                ShareLink(items: sharing) { Label("Share", systemImage: "square.and.arrow.up") }.buttonStyle(.borderedProminent)
                Button("Done") { sharing = [] }
            }
            .padding(24)
        }
    }

    private func dayHead(_ day: HeldDay<Doc.Media>) -> some View {
        let ids = day.items.map(\.item.id)
        let all = ids.allSatisfy(picked.contains)
        return HStack(spacing: 6) {
            if !picked.isEmpty {
                Button { if all { picked.subtract(ids) } else { picked.formUnion(ids) } } label: {
                    Image(systemName: all ? "checkmark.circle.fill" : "circle").foregroundStyle(all ? Theme.accent : Theme.muted)
                }
                .buttonStyle(.plain)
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
                        model.viewer = ViewerRequest(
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
                                Text(mem.subtitle).font(.caption2).foregroundStyle(.white.opacity(0.85)).lineLimit(1)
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

    private func tile(_ item: Item, stackSlot: PhotoStackSlot<Item>? = nil) -> some View {
        let facts = Doc.mediaFacts(in: item.card, id: item.id)
        let isFav = facts?.favorite == true
        return ShapedFill(media: item.media, facts: facts, vaultId: item.card.vaultId)
            .overlay(alignment: .topLeading) {
                if !picked.isEmpty {
                    Image(systemName: picked.contains(item.id) ? "checkmark.circle.fill" : "circle")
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
                if isFav {
                    Image(systemName: "star.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.yellow)
                        .shadow(color: .black.opacity(0.6), radius: 2)
                        .padding(6)
                }
            }
            .overlay { if picked.contains(item.id) { RoundedRectangle(cornerRadius: 6).strokeBorder(Theme.accent, lineWidth: 3) } }
            .contentShape(Rectangle())
            .onTapGesture {
                if !picked.isEmpty {
                    toggle(item.id)
                } else if let slot = stackSlot {
                    var entries: [String: (card: String, day: String)] = [:]
                    for it in slot.items { entries[it.id] = (it.card.id, Stream.entryDay(it.card)) }
                    model.viewer = ViewerRequest(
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

/// A photo or a video's still filling its tile, which is cut to its shape; its shape kept once it's seen.
struct ShapedFill: View {
    @Environment(AppModel.self) private var model
    let media: Doc.Media
    var facts: PhotoFacts? = nil
    let vaultId: String
    @State private var image: PlatformImage?

    var body: some View {
        ZStack {
            Theme.sunken
            if let image { Image(platform: image).resizable().scaledToFill() } else { Image(systemName: "photo").foregroundStyle(Theme.muted) }
        }
        .overlay(alignment: .topTrailing) {
            if case .video(let f) = media { VideoMark(duration: f.duration) }
            else if facts?.motion != nil { LiveBadge() }
        }
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .task(id: "\(media.id):\(facts?.edited ?? "")") {
            let id: String =
                switch media {
                case .photo(let id): Doc.displayPhotoId(id, facts: facts)
                case .video(let file): file.poster ?? Doc.posterId(file.id)
                }
            image = await Attachments.shared.thumbnail(id, pixels: 800, model: model)
            if let image, image.size.height > 0 { PhotoShapes.shared.keep(media.id, Double(image.size.width / image.size.height)) }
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
