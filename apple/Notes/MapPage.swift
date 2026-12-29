import MapKit
import Network
import NotesKit
import SwiftUI

/// What to show on the Map from elsewhere (Show on map): the place, and the entry or photo to mark there.
struct MapFocus: Equatable {
    let n = UUID()
    let place: PhotoPlace
    var cardId: String?
    var photoId: String?

    /// Near enough to see the neighbourhood, as the web's.
    static let zoom = 14.0
}

extension WindowState {
    /// Opens the Map at a place, over whatever was open.
    func showOnMap(_ place: PhotoPlace, cardId: String? = nil, photoId: String? = nil) {
        openEntry = nil
        viewer = nil
        mapFocus = MapFocus(place: place, cardId: cardId, photoId: photoId)
        page = .map()
    }
}

extension AppModel {
    /// Opens the Map at a place in the active window, over whatever was open.
    func showOnMap(_ place: PhotoPlace, cardId: String? = nil, photoId: String? = nil) {
        activeWindow?.showOnMap(place, cardId: cardId, photoId: photoId)
    }

    /// Where an entry goes on the Map: where it was written, else where its first photo with a place was taken.
    func place(of card: Card) -> (place: PhotoPlace, photoId: String?)? {
        let points = MapPoints.of([card], places: photoPlaces)
        if let written = points.first(where: { $0.kind == .entry }) { return (written.place, nil) }
        for m in ([card.content] + card.morePages).flatMap(Doc.media) {
            if let p = points.first(where: { $0.id == m.id }) { return (p.place, p.id) }
        }
        return nil
    }

    /// Where a photo or video was taken, set by hand: in this account's own record, so an old block's is cleared.
    func savePlace(ofPhoto id: String, in card: Card, _ place: PhotoPlace?) {
        if let place {
            var patches: [String: PlacePatch] = [:]
            for part in [id, Doc.originalId(id), Doc.motionId(id)] { patches[part] = placePatches[part] }
            putPhotoPlace(photoId: id, vaultId: card.vaultId, place: place, patches: patches)
        } else {
            removePhotoPlace(photoId: id, quiet: true)
        }
        if Doc.mediaFacts(in: card, id: id)?.place != nil { update(card.id) { MediaPatch.apply(to: &$0, mediaId: id, patch: ["place": nil]) } }
        say(place == nil ? "Location removed" : "Location updated")
    }
}

/// Show on map and Open in Google Maps, for an entry, a photo or a video that has a place.
struct LocationItems: View {
    @Environment(WindowState.self) private var window
    @Environment(\.openURL) private var openURL
    let place: PhotoPlace
    var cardId: String?
    var photoId: String?

    var body: some View {
        Section {
            Button { window.showOnMap(place, cardId: cardId, photoId: photoId) } label: { Label("Show on map", systemImage: "map") }
            if let url = place.googleMapsURL {
                Button { openURL(url) } label: { Label("Open in Google Maps", systemImage: "arrow.up.forward.square") }
            }
        }
    }
}

/// What the Map shows, worked out again only when something it's made of changes: moving the map redraws the page.
@MainActor
final class MapShelf {
    struct Key: Equatable {
        var index: Int
        var filter: StreamFilter
        var today: String
        var sharedInto: SharedInto
        var show: MapShown
        var query: String
        var search: Int
        var photoText: Int
        var semantic: Set<String>
        var queryPersonPhotoIds: Set<String>
        var places: [String: KnownPhotoPlace]
        var sensitiveSignature: [String]
    }

    struct Shown {
        var points: [MapPoint] = []
        /// Each entry once, under the day of its newest point in view.
        var entries: [(day: String, cards: [Card])] = []
        var photoDays: [PhotoShelf.Day] = []
        var photos: [PhotosPage.Item] = []
        var facts: [String: PhotoFacts] = [:]
        var told: [String: Double] = [:]
        var railKeys: [String] = []
        var railIds: [String] = []
        var count = 0
    }

    private var key: Key?
    private(set) var version = 0
    private(set) var clusters = MapClusters([])
    private var shownFor: (version: Int, view: MapBounds?)?
    private(set) var shown = Shown()
    private var shownVersion = 0
    private var laidFor: (shown: Int, shapes: Int, width: CGFloat)?
    private var laid: PhotoShelf.Laid = ([], [], 0)

    /// The entries a filter leaves, by the rules the web's Map has: a date is left to each point's own day.
    static func cards(_ filter: StreamFilter, _ model: AppModel) -> [Card] {
        let keep = Stream.matcher(filter.with { $0.when = nil }, today: model.today, sharedInto: model.sharedInto)
        let scopedFeedSettings = filter.vaultId.flatMap { model.vault($0)?.chat?.feed }
        return model.index.live.filter { card in
            card.isEntry && !card.archived && !card.template && keep(card, nil)
                && !FeedDigest.isFeedCardSensitive(card.feed, settings: model.vault(card.vaultId)?.chat?.feed)
                && !FeedDigest.isFeedCardSensitive(card.feed, settings: scopedFeedSettings)
        }
    }

    static func points(
        _ filter: StreamFilter,
        _ show: MapShown,
        _ model: AppModel,
        hits: Set<String>? = nil,
        photoHits: Set<String> = []
    ) -> [MapPoint] {
        let filteredCards = cards(filter, model).filter { card in
            guard let hits else { return true }
            if hits.contains(card.id) { return true }
            guard !photoHits.isEmpty else { return false }
            return ([card.content] + card.morePages).contains { page in
                Doc.media(page).contains { photoHits.contains($0.id) }
            }
        }
        let all = MapPoints.of(filteredCards, show: show, places: model.photoPlaces, range: filter.when.map { Stream.whenRange($0, today: model.today) })
        guard let hits else { return all }
        return all.filter { point in
            if hits.contains(point.cardId) { return true }
            switch point.kind {
            case .photo: return photoHits.contains(point.id)
            // Only cards with a matching photo got this far: their written-at pin stays with it.
            case .entry: return true
            }
        }
    }

    func update(_ key: Key, view: MapBounds?, model: AppModel) {
        if key != self.key {
            self.key = key
            version += 1
            let searching = !key.query.isEmpty
            let hits = searching ? Set(model.textSearchHits(key.query).map(\.card.id)) : nil
            let photoHits: Set<String> = searching
                ? model.photoTextMatches(key.query).union(key.semantic).union(key.queryPersonPhotoIds)
                : []
            clusters = MapClusters(Self.points(key.filter, key.show, model, hits: hits, photoHits: photoHits))
        }
        if let was = shownFor, was.version == version, was.view == view { return }
        shownFor = (version, view)
        shownVersion += 1
        shown = make(key.show, view, model)
    }

    private func make(_ show: MapShown, _ view: MapBounds?, _ model: AppModel) -> Shown {
        var out = Shown()
        out.points = view.map { v in clusters.points.filter { v.contains($0.place) } } ?? clusters.points
        guard show == .photos else {
            var seen = Set<String>()
            for p in out.points where seen.insert(p.cardId).inserted {
                guard let card = model.card(p.cardId) else { continue }
                if out.entries.last?.day != p.day { out.entries.append((p.day, [])) }
                out.entries[out.entries.count - 1].cards.append(card)
                out.railKeys.append(p.day)
                out.railIds.append(card.id)
            }
            out.count = out.railIds.count
            return out
        }
        let held = Self.items(out.points, model)
        out.photos = held.items
        out.facts = held.facts
        out.told = held.told
        for (item, day) in zip(held.items, held.days) {
            if out.photoDays.last?.day != day { out.photoDays.append(PhotoShelf.Day(day: day)) }
            out.photoDays[out.photoDays.count - 1].items.append(item)
            out.photoDays[out.photoDays.count - 1].slots.append(PhotoStackSlot(id: item.id, top: item, items: [item], stackKey: nil))
            out.railKeys.append(day)
            out.railIds.append(item.id)
        }
        out.count = out.photos.count
        return out
    }

    /// The photos and videos among some points, in their order, with what their entries say of them.
    static func items(_ points: [MapPoint], _ model: AppModel) -> (items: [PhotosPage.Item], days: [String], facts: [String: PhotoFacts], told: [String: Double]) {
        var media: [String: PhotosPage.Item] = [:], facts: [String: PhotoFacts] = [:], told: [String: Double] = [:]
        let photos = points.filter { $0.kind == .photo }
        for id in Set(photos.map(\.cardId)) {
            guard let card = model.card(id) else { continue }
            for page in [card.content] + card.morePages {
                for m in Doc.media(page) where media[m.id] == nil { media[m.id] = PhotosPage.Item(media: m, card: card) }
                facts.merge(Doc.mediaFacts(page)) { a, _ in a }
                told.merge(Doc.photoRatios(page)) { a, _ in a }
            }
        }
        let found = photos.compactMap { p in media[p.id].map { ($0, p.day) } }
        return (found.map(\.0), found.map(\.1), facts, told)
    }

    func layout(_ width: CGFloat) -> PhotoShelf.Laid {
        let now = (shown: shownVersion, shapes: PhotoShapes.shared.version, width: width)
        if let was = laidFor, was == now { return laid }
        laidFor = now
        laid = PhotoShelf.lay(shown.photoDays, told: shown.told, width)
        return laid
    }
}

/// Where entries were written and photos taken, on a map, as the web's: a layout of a space, and across spaces from
/// More. The filter row narrows it, with Show (entries or photos alone) and Place (the cities written in, by how much);
/// the search finds entries, and towns to go to. The map stays above what's in view of it: the journal's bubbles by
/// day, or the Photos page's grid for photos alone.
struct MapPage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.colorScheme) private var scheme
    @AppStorage("mapPins") private var pins = true
    @State private var filter: StreamFilter
    @State private var show = MapShown.all
    @State private var shelf = MapShelf()
    @State private var view: MapBounds?
    @State private var go: MapGo?
    @State private var you: PhotoPlace?
    @State private var locating = false
    @State private var pickedPlace: Town?
    @State private var focus: MapFocus?
    @State private var pointed: MapHighlight?
    @State private var query = ""
    @State private var searching = false
    @State private var semanticHits: Set<String> = []
    @State private var offline = false
    @State private var unloaded = false
    @State private var rail = RailPlace()
    @State private var position = ScrollPosition()
    @State private var near: ClosedRange<CGFloat> = 0...2000
    @State private var datesFrom: String?
    /// Where the list was slid to over the map (`MapGrip`), kept while the page is: back from an entry it's as it was.
    @State private var stop = MapStop.half
    @State private var sliding: CGFloat?

    init(initialFilter: StreamFilter = StreamFilter(across: true)) { _filter = State(initialValue: initialFilter) }

    private struct SemanticSearchKey: Equatable {
        let query: String
        let vaultId: String?
        let lockedVaults: Set<String>
    }

    private var inSpace: String? { !filter.across ? filter.vaultId : nil }
    private var keep: String { "\(model.accountId)|\(filter.vaultId ?? "")|\(filter.across)" }

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        // Asked here too, as what they find may be ready only later, and the page is drawn again then.
        let _ = model.textSearchHits(q)
        let _ = model.photoTextMatches(q)
        let _ = model.index
        let queryPersonPhotoIds: Set<String> = q.isEmpty
            ? []
            : PhotoPeople.photosMatchingPersonQuery(
                in: model.people.visiblePeople(allowed: window.peopleVaultIds(for: filter, in: model), includeHidden: true),
                query: q
            )
        let _ = shelf.update(MapShelf.Key(
            index: model.indexVersion, filter: window.scoped(filter, in: model), today: model.today, sharedInto: model.sharedInto, show: show, query: q,
            search: q.isEmpty ? 0 : model.searchVersion, photoText: q.isEmpty ? 0 : model.photoTextVersion,
            semantic: q.isEmpty ? [] : semanticHits, queryPersonPhotoIds: queryPersonPhotoIds, places: model.photoPlaces,
            sensitiveSignature: model.vaults.compactMap { v in
                guard let s = v.chat?.feed?.sensitiveSources, !s.isEmpty else { return nil }
                return "\(v.id):\(s.joined(separator: ","))"
            }
        ), view: view, model: model)
        let shown = shelf.shown
        let points = shelf.clusters.points
        let towns = points.isEmpty && q.isEmpty ? nil : PlaceNames.shared.ready
        let found = q.isEmpty ? [] : towns?.find(q, limit: 4) ?? []
        let title = inSpace.flatMap { model.vault($0)?.name } ?? "Map"
        let countText = points.isEmpty ? nil : shown.count.formatted()
        #if os(iOS)
        let iosSubtitle: String? = countText
        #else
        let iosSubtitle: String? = nil
        #endif
        VStack(spacing: 0) {
            FilterRow(filter: $filter, pickDates: .constant(false), mode: .map, space: filter.vaultId == nil || filter.across,
                      leadOn: show != .all || pickedPlace != nil, onClear: { show = .all; showAll() }, inView: tagged, lead: { chips(points, towns) }, end: {
                LayoutMenu(current: .map, filter: filter).padding(.trailing, 8)
            })
            GeometryReader { geo in
                let wide = geo.size.width >= 600
                // As tall as the map is: the list slides over all but a strip of it, the map staying where it is.
                let tall = wide ? min(430, max(240, geo.size.height * 0.48)) : min(340, max(220, geo.size.height * 0.46))
                let showing = sliding ?? (stop == .half ? tall : MapStop.stripHeight)
                VStack(spacing: 0) {
                    stage(points, q, wide: wide, tall: tall, showing: showing)
                    MapGrip(stop: $stop, sliding: $sliding, tall: tall)
                    below(shown, found, any: !points.isEmpty)
                }
            }
        }
        .pageBackground()
        .macSerifTitle(title, subtitle: iosSubtitle, count: countText, inlineOnIOS: true)
        .pageSearchBar(isPresented: $searching, query: $query, placeholder: "Search the map")
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if !searching {
                    Button { searching = true } label: { Label("Search", systemImage: "magnifyingglass") }
                        .keyboardShortcut("/", modifiers: [])
                }
                if let vaultId = inSpace { SpaceMenuButton(vaultId: vaultId) }
                PhoneTail()
            }
        }
        .placesPhoneTail()
        .sheet(id: $datesFrom) { day in DatesDialog(filter: $filter, startDay: day) }
        .onChange(of: window.mapFocus, initial: true) { _, next in
            // Only the Map across spaces is opened at a place.
            guard let next, filter.across || filter.vaultId == nil else { return }
            window.mapFocus = nil
            focus = next
            pickedPlace = nil
            send(.place(next.place, zoom: MapFocus.zoom))
        }
        .task(id: SemanticSearchKey(query: query, vaultId: filter.vaultId, lockedVaults: model.lockedVaults)) {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.count < 2 {
                semanticHits = []
                return
            }
            semanticHits = []
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            semanticHits = await model.searchSemanticPhotos(trimmed, vaultId: filter.vaultId)
        }
        .task {
            for await path in NWPathMonitor() { offline = path.status == .unsatisfied }
        }
    }

    // MARK: The filter row

    @ViewBuilder
    private func chips(_ points: [MapPoint], _ towns: Gazetteer?) -> some View {
        PickMenuChip(title: "Show", label: show == .all ? "Show" : show == .entries ? "Entries" : "Photos", isSet: show != .all) {
            [
                FilterPickItem(id: "any", label: "Entries and photos", checked: show == .all) { show = .all },
                FilterPickItem(id: "entries", label: "Entries", icon: "doc.text", checked: show == .entries) { show = .entries },
                FilterPickItem(id: "photos", label: "Photos", icon: "photo", checked: show == .photos) { show = .photos },
            ]
        }
        if let towns, !points.isEmpty {
            PickMenuChip(title: "Place", label: pickedPlace?.name ?? "Place", isSet: pickedPlace != nil, searchNoun: "places", emptyText: "No towns near what’s here.") {
                [FilterPickItem(id: "any", label: "All places", checked: pickedPlace == nil) { showAll() }]
                    + towns.places(of: points).map { town, count in
                        FilterPickItem(id: String(town.rank), label: town.label(), icon: "mappin.and.ellipse", hint: count.formatted(), checked: pickedPlace == town) { goTo(town) }
                    }
            }
        }
    }

    /// The entries in view of the map under another filter, for the Tag chip's choices.
    private func tagged(_ filter: StreamFilter) -> Set<String> {
        Set(MapShelf.points(filter, show, model).filter { view?.contains($0.place) ?? true }.map(\.cardId))
    }

    private func goTo(_ town: Town) {
        pickedPlace = town
        focus = nil
        send(.place(town.place, zoom: 11))
    }

    private func showAll() {
        pickedPlace = nil
        focus = nil
        send(.fit)
    }

    /// Moves the map somewhere, showing more of it if the list was slid over all but a strip.
    private func send(_ to: MapGo.To) {
        if stop == .strip { withAnimation(.easeOut(duration: 0.22)) { stop = .half } }
        go = MapGo(to: to)
    }

    private func locate() {
        locating = true
        Task {
            do {
                let here = try await LocationFetcher.shared.fetch(named: false).place
                pickedPlace = nil
                focus = nil
                you = here
                send(.place(here, zoom: 13))
            } catch {
                model.say(error.localizedDescription)
            }
            locating = false
        }
    }

    // MARK: The map

    /// What's marked on the map: what's pointed at in the list, else what Show on map came for.
    private var highlight: MapHighlight? {
        if let pointed { return pointed }
        guard let focus else { return nil }
        let points = shelf.clusters.points
        if let id = focus.photoId { return points.first { $0.id == id }.map { MapHighlight([$0]) } ?? MapHighlight(id: id, place: focus.place) }
        if let id = focus.cardId {
            let mine = points.filter { $0.cardId == id }
            if let written = mine.first(where: { $0.kind == .entry }) { return MapHighlight([written]) }
            return mine.isEmpty ? MapHighlight(id: id, place: focus.place) : MapHighlight(mine)
        }
        return MapHighlight(id: "focus", place: focus.place)
    }

    /// The map, `tall`, with as much of it showing as the list leaves (`showing`): its buttons are along what shows.
    private func stage(_ points: [MapPoint], _ q: String, wide: Bool, tall: CGFloat, showing: CGFloat) -> some View {
        MapCanvas(
            clusters: shelf.clusters, version: shelf.version, look: DisplayPrefs.shared.mapLook, keep: keep,
            start: focus.map { ($0.place, MapFocus.zoom) }, go: go, you: you, highlight: highlight, pins: pins, covered: max(0, tall - showing),
            onView: { bounds in
                view = bounds
                if let town = pickedPlace, !bounds.contains(town.place) { pickedPlace = nil }
            },
            onOpen: open, onProblem: { unloaded = $0 }
        )
        .id(keep)
        .frame(height: tall)
        .frame(height: showing, alignment: .top)
        .clipped()
        .overlay(alignment: .bottomLeading) {
            HStack(spacing: 6) {
                MapLookMenu()
                if !points.isEmpty {
                    Button { pins.toggle() } label: { Image(systemName: "mappin").mapButton(on: pins) }
                        .buttonStyle(.plain)
                        .help(pins ? "Hide pins" : "Show pins")
                        .accessibilityLabel("Pins")
                        .accessibilityAddTraits(pins ? .isSelected : [])
                }
            }
            .padding(10)
            // Clear of Apple's name and its Legal link along the map's foot.
            .padding(.bottom, 16)
        }
        .overlay(alignment: .bottomTrailing) {
            // Not with a strip of the map: it'd be over what's to see.
            if showing > MapStop.stripHeight + 40 { locateButton }
        }
        #if os(macOS)
        .overlay(alignment: .topTrailing) {
            VStack(spacing: 4) {
                Button { go = MapGo(to: .zoom(by: 1)) } label: { Image(systemName: "plus").mapButton() }.help("Zoom in").accessibilityLabel("Zoom in")
                Button { go = MapGo(to: .zoom(by: -1)) } label: { Image(systemName: "minus").mapButton() }.help("Zoom out").accessibilityLabel("Zoom out")
            }
            .buttonStyle(.plain)
            .padding(10)
        }
        #endif
        .overlay(alignment: .top) {
            if offline || unloaded { Text("The map needs a connection to draw. What’s on it is listed all the same.").mapNote() }
        }
        .overlay {
            if points.isEmpty, model.loaded { Text(emptyText(q)).mapNote() }
        }
        .clipShape(RoundedRectangle(cornerRadius: wide ? 14 : 0))
        .overlay { if wide { RoundedRectangle(cornerRadius: 14).strokeBorder(Theme.line) } }
        .overlay(alignment: .bottom) { if !wide { Theme.line.frame(height: 1) } }
        .padding(wide ? EdgeInsets(top: 12, leading: 16, bottom: 0, trailing: 16) : EdgeInsets())
    }

    private var locateButton: some View {
        Button(action: locate) {
            Group { if locating { ProgressView().controlSize(.small) } else { Image(systemName: "location") } }.mapButton()
        }
        .buttonStyle(.plain)
        .disabled(locating)
        .help("Move to current location")
        .accessibilityLabel(locating ? "Finding current location" : "Move to current location")
        .padding(10)
        .padding(.bottom, 16)
    }

    private func emptyText(_ q: String) -> String {
        if !q.isEmpty { return "No entries with “\(q)” were written somewhere, nor have photos that say where they were taken." }
        if filter.isNarrowed || show != .all {
            return "Nothing here has a place. Entries show once written somewhere, and photos once they say where they were taken."
        }
        return "Nothing’s on the map yet. Entries show here once they’re written somewhere, with Add location to new entries on (Settings, Writing) or Current location from +, and photos once they say where they were taken."
    }

    /// An entry opens over the page, a photo full screen among those in view. Several at one spot that no zoom tells
    /// apart open as their photos, or, with none, as the list under the map.
    private func open(_ cluster: MapCluster) {
        let first = cluster.points[0]
        if cluster.count == 1, first.kind == .entry { window.openEntry = first.cardId; return }
        if let photo = cluster.points.first(where: { $0.kind == .photo }) {
            openPhoto(photo.id, among: cluster.count == 1 ? shelf.shown.points : cluster.points)
        } else {
            send(.place(cluster.place, zoom: 18.5))
        }
    }

    private func openPhoto(_ id: String, among points: [MapPoint]) {
        let held = MapShelf.items(points, model)
        guard let start = held.items.first(where: { $0.id == id }) else { return }
        let entries = Dictionary(zip(held.items, held.days).map { ($0.id, (card: $0.card.id, day: $1)) }) { a, _ in a }
        window.viewer = ViewerRequest(media: held.items.map(\.media), start: id, vaultId: start.card.vaultId, entries: entries)
    }

    // MARK: What's in view of it

    @ViewBuilder
    private func below(_ shown: MapShelf.Shown, _ found: [Town], any: Bool) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 8) {
                    if !found.isEmpty { townRows(found) }
                    if any, shown.count == 0, found.isEmpty {
                        VStack(spacing: 8) {
                            Text("No \(show == .photos ? "photos" : show == .entries ? "entries" : "entries or photos") in this area. Zoom out or pan around.")
                            Button("Show all places", action: showAll).buttonStyle(.plain).foregroundStyle(Theme.accent).fontWeight(.medium)
                        }
                        .font(.subheadline).foregroundStyle(Theme.muted).multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.vertical, 30)
                    } else if show == .photos {
                        PhotoCanvas(days: shown.photoDays, layout: shelf.layout, rail: rail, railIds: shown.railIds, near: near) { day in
                            Button { datesFrom = day.day } label: {
                                Text(DateKey.relativeDay(day.day, today: model.today)).font(.system(size: 15, weight: .semibold)).foregroundStyle(Theme.text).lineLimit(1)
                            }
                            .buttonStyle(.plain)
                            .padding(.bottom, 8)
                        } tile: { slot in
                            photoTile(slot.top, facts: shown.facts[slot.id])
                        }
                    } else {
                        entries(shown)
                    }
                }
                .padding(16)
                .coordinateSpace(.named(RailPlace.space))
            }
            .onScrollGeometryChange(for: ClosedRange<CGFloat>.self, of: PhotoCanvasRange.of) { _, range in near = range }
            .pageRail(keys: shown.railKeys, ids: shown.railIds, name: { DateKey.relativeDay($0, today: model.today) }, place: rail, position: $position, proxy: proxy, keep: "\(keep) map")
        }
    }

    private func entries(_ shown: MapShelf.Shown) -> some View {
        LazyVStack(alignment: .leading, spacing: 8) {
            ForEach(shown.entries, id: \.day) { group in
                DayBadge(day: group.day, sort: .newest) { datesFrom = $0 }
                ForEach(group.cards) { card in
                    VStack(alignment: .leading, spacing: 4) {
                        if MediaEntry.isPureMedia(card) {
                            MediaBubbleView(card: card)
                        } else {
                            BubbleView(card: card)
                        }
                        if card.isStack, window.openStacks.contains(card.id) { StackCardsView(stack: card) }
                    }
                    .onHover { over in point(over ? shelf.shown.points.filter { $0.cardId == card.id } : nil) }
                    .id(card.id)
                    .railRow(card.id, rail)
                }
            }
        }
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
    }

    private func photoTile(_ item: PhotosPage.Item, facts: PhotoFacts?) -> some View {
        ShapedFill(media: item.media, facts: facts, vaultId: item.card.vaultId)
            .overlay(alignment: .bottomLeading) { if facts?.favorite == true { FavoriteMark() } }
            .contentShape(Rectangle())
            .onTapGesture { openPhoto(item.id, among: shelf.shown.points) }
            .spokenButton("\(item.media.spokenName(facts)) in \(item.card.displayTitle)\(facts?.favorite == true ? ", favorite" : "")")
            .onHover { over in point(over ? shelf.shown.points.filter { $0.id == item.id } : nil) }
            .contextMenu { PhotoItemMenu(item: item) }
    }

    /// Marks on the map what the pointer is over in the list.
    private func point(_ points: [MapPoint]?) {
        if points != nil { focus = nil }
        pointed = points.map { MapHighlight($0) }
    }

    private func townRows(_ towns: [Town]) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 240), spacing: 6)], spacing: 6) {
            ForEach(towns, id: \.rank) { town in
                Button { goTo(town) } label: {
                    HStack(spacing: 11) {
                        Image(systemName: "map").foregroundStyle(Theme.accent).frame(width: 38, height: 38).background(RoundedRectangle(cornerRadius: 8).fill(Theme.sunken))
                        VStack(alignment: .leading, spacing: 1) {
                            Text(town.label()).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text).lineLimit(1)
                            Text("Go there on the map").font(.system(size: 12.5)).foregroundStyle(Theme.muted)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface).stroke(Theme.line))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: 720)
    }
}

/// The Map theme button at the map's foot, the same choice as Settings, Appearance.
private struct MapLookMenu: View {
    var body: some View {
        @Bindable var prefs = DisplayPrefs.shared
        Menu {
            Picker("Map theme", selection: $prefs.mapLook) {
                ForEach(MapLook.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .pickerStyle(.inline)
        } label: {
            // An icon alone, as the web's, its name in the tooltip; the looks are named in the menu.
            Image(systemName: "square.3.layers.3d").mapButton()
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Map theme: \(prefs.mapLook.label)")
        .accessibilityLabel("Map theme: \(prefs.mapLook.label)")
    }
}

extension View {
    /// A button on the map, as the web's `.map-view__tool`: an icon alone, filled while what it shows is on.
    fileprivate func mapButton(on: Bool = false) -> some View {
        font(.system(size: 15, weight: .medium)).foregroundStyle(on ? Theme.onAccent : Theme.text).frame(width: 34, height: 34)
            .background(RoundedRectangle(cornerRadius: 10).fill(on ? Theme.accent : Theme.surface).stroke(on ? Theme.accent : Theme.line))
            .shadow(color: .black.opacity(0.14), radius: 4, y: 2)
            .contentShape(Rectangle())
    }

    /// Something said over the map.
    func mapNote() -> some View {
        font(.system(size: 14)).foregroundStyle(Theme.text).padding(.horizontal, 14).padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 12).fill(Theme.surface).stroke(Theme.line))
            .frame(maxWidth: 420).padding(12)
            .allowsHitTesting(false)
    }
}

/// Where the list stops when slid over the map: over all but a strip of it, or halfway, as the web's (`MapGrip`).
enum MapStop {
    case strip, half
    /// How much of the map the strip leaves.
    static let stripHeight: CGFloat = 124
}

/// The grip between the Map and the list under it, as the web's (since 2026-12-09): dragged up, the list slides over the
/// map, as a photo library's sheet does, and the map stays where it is. Let go, it settles at the nearer of its two
/// stops, flicked, at the one it was going to; pressed, it goes to the other.
private struct MapGrip: View {
    @Binding var stop: MapStop
    /// How much of the map shows while it's dragged.
    @Binding var sliding: CGFloat?
    let tall: CGFloat
    @State private var from: CGFloat?
    @State private var over = false
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        let label = stop == .half ? "Enlarge the list" : "Show more of the map"
        Capsule()
            .fill(sliding != nil || over ? Theme.accent : Theme.muted.opacity(0.45))
            .frame(width: 40, height: 4)
            .frame(maxWidth: .infinity)
            #if os(iOS)
            .frame(height: 28)
            #else
            .frame(height: 20)
            .onHover { over = $0 }
            .pointerStyle(sliding != nil ? .grabActive : .grabIdle)
            #endif
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 4, coordinateSpace: .global)
                    .onChanged { drag in
                        let start = from ?? (stop == .half ? tall : MapStop.stripHeight)
                        from = start
                        sliding = min(tall, max(MapStop.stripHeight, start + drag.translation.height))
                    }
                    .onEnded { drag in
                        let start = from ?? (stop == .half ? tall : MapStop.stripHeight)
                        from = nil
                        // Where a flick was going, not only where it was let go.
                        let to = start + drag.predictedEndTranslation.height
                        settle(abs(to - tall) < abs(to - MapStop.stripHeight) ? .half : .strip)
                    }
            )
            .onTapGesture { settle(stop == .half ? .strip : .half) }
            .help(label)
            .accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { settle(stop == .half ? .strip : .half) }
    }

    private func settle(_ to: MapStop) {
        withAnimation(still ? nil : .easeOut(duration: 0.22)) {
            sliding = nil
            stop = to
        }
    }
}

