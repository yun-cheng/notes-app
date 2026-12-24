import MapKit
import NotesKit
import SwiftUI

/// The looks a map can have. Apple's maps have no OpenStreetMap themes, so these are the nearest to the web's: its own
/// light and dark, a pale one, and satellite pictures.
enum MapLook: String, CaseIterable {
    case auto, bright, minimal, midnight, satellite

    var label: String {
        switch self {
        case .auto: "Auto (light or dark)"
        case .bright: "Bright"
        case .minimal: "Minimal"
        case .midnight: "Midnight"
        case .satellite: "Satellite"
        }
    }

    /// Its land and water, for the swatch beside its name.
    func swatch(dark: Bool) -> (Color, Color) {
        switch self {
        case .auto: (dark ? MapLook.midnight : .bright).swatch(dark: dark)
        case .bright: (Color(red: 0.97, green: 0.95, blue: 0.92), Color(red: 0.55, green: 0.80, blue: 0.94))
        case .minimal: (Color(red: 0.95, green: 0.95, blue: 0.94), Color(red: 0.78, green: 0.85, blue: 0.89))
        case .midnight: (Color(red: 0.22, green: 0.24, blue: 0.27), Color(red: 0.11, green: 0.19, blue: 0.28))
        case .satellite: (Color(red: 0.30, green: 0.42, blue: 0.26), Color(red: 0.09, green: 0.20, blue: 0.33))
        }
    }

    @MainActor
    func apply(to map: MKMapView, places: Bool) {
        switch self {
        case .satellite:
            let look = MKHybridMapConfiguration(elevationStyle: .flat)
            look.pointOfInterestFilter = places ? .includingAll : .excludingAll
            map.preferredConfiguration = look
        default:
            #if os(macOS)
            // Keep macOS flat 2D matching iOS and use `.muted` emphasis to tone down bright white Tropic/Equator lines at world zoom.
            let look = MKStandardMapConfiguration(elevationStyle: .flat, emphasisStyle: .muted)
            #else
            let look = MKStandardMapConfiguration(elevationStyle: .flat, emphasisStyle: self == .minimal ? .muted : .default)
            #endif
            look.pointOfInterestFilter = places ? .includingAll : .excludingAll
            map.preferredConfiguration = look
        }
        #if os(macOS)
        map.appearance = self == .auto ? nil : NSAppearance(named: self == .midnight ? .darkAqua : .aqua)
        #else
        map.overrideUserInterfaceStyle = self == .auto ? .unspecified : self == .midnight ? .dark : .light
        #endif
    }
}

/// Somewhere for the map to go: asked anew each time (`n`), though it's the same place.
struct MapGo: Equatable {
    enum To: Equatable { case fit, place(PhotoPlace, zoom: Double), zoom(by: Double) }
    let n = UUID()
    let to: To
}

/// What the list under the map points at, marked where it is: a photo by itself, an entry by a dot.
struct MapHighlight: Equatable {
    struct Spot: Hashable {
        let id: String
        let place: PhotoPlace
        var thumb: String?
    }
    var spots: [Spot]

    /// An entry's points, or one photo's; those at one spot once, by their photo.
    init(_ points: [MapPoint]) {
        var at: [PhotoPlace: Spot] = [:]
        for p in points where at[p.place] == nil || (at[p.place]?.thumb == nil && p.thumb != nil) { at[p.place] = Spot(id: p.id, place: p.place, thumb: p.thumb) }
        spots = at.values.sorted { $0.id < $1.id }
    }

    init(id: String, place: PhotoPlace) { spots = [Spot(id: id, place: place)] }
}

/// Zoom as the web's map counts it, the world 512 points across at 0, so the two open at the same distance.
@MainActor
enum WebZoom {
    static func of(_ map: MKMapView) -> Double {
        guard map.bounds.width > 0, map.visibleMapRect.width > 0 else { return 0 }
        return log2(Double(map.bounds.width) * MKMapSize.world.width / map.visibleMapRect.width / 512)
    }

    static func rect(_ place: PhotoPlace, zoom: Double, in size: CGSize) -> MKMapRect {
        let c = MKMapPoint(CLLocationCoordinate2D(latitude: place.lat, longitude: place.lng))
        let scale = min(MKMapSize.world.width / (512 * pow(2, zoom)), MKMapSize.world.width / max(1, Double(size.width)))
        let w = Double(size.width) * scale, h = Double(size.height) * scale
        return MKMapRect(x: c.x - w / 2, y: c.y - h / 2, width: w, height: h)
    }

    /// As far out as Apple's flat map goes: about a thousand points for the whole world, so a phone shows part of it.
    private static let farthest = 1.0

    /// The zoom and middle that show every place, with 64 points to spare and no nearer than 13. Where the map can't go
    /// out that far, it's around where most are.
    static func fit(_ clusters: MapClusters, in size: CGSize) -> MKMapRect {
        guard let bounds = MapBounds(around: clusters.points.map(\.place)) else { return rect(PhotoPlace(lat: 30, lng: 10), zoom: farthest, in: size) }
        let a = MKMapPoint(CLLocationCoordinate2D(latitude: bounds.north, longitude: bounds.west))
        let b = MKMapPoint(CLLocationCoordinate2D(latitude: bounds.south, longitude: bounds.east))
        let room = (w: max(40, Double(size.width) - 128), h: max(40, Double(size.height) - 128))
        let scale = max(abs(b.x - a.x) / room.w, abs(b.y - a.y) / room.h, 1e-9)
        let zoom = min(13, log2(MKMapSize.world.width / (512 * scale)))
        if zoom < farthest, let most = clusters.at(zoom: farthest).max(by: { $0.count < $1.count }) { return rect(most.place, zoom: farthest, in: size) }
        let mid = MKMapPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2).coordinate
        return rect(PhotoPlace(lat: mid.latitude, lng: mid.longitude), zoom: zoom, in: size)
    }
}

/// A map that says when it first has a size, so it opens at the right place rather than moving there.
final class SizedMapView: MKMapView {
    var onSized: (() -> Void)?

    private func sized() {
        guard bounds.width > 10, bounds.height > 10, let start = onSized else { return }
        onSized = nil
        start()
    }

    #if os(macOS)
    override func layout() { super.layout(); sized() }
    #else
    override func layoutSubviews() { super.layoutSubviews(); sized() }
    #endif
}

/// The Map itself, as the web's `MapView`, on Apple's maps: an always-on heat map of where most was written, under
/// clusters (a count, or the newest photo with its count), entries' pins and photos. A cluster pressed zooms into it;
/// a pin or a photo opens. Nothing of the entries leaves the device.
struct MapCanvas {
    @Environment(AppModel.self) private var model
    let clusters: MapClusters
    /// Goes up as the points change.
    let version: Int
    let look: MapLook
    /// The place this map is of (a space's, or across spaces), to open where it was left.
    let keep: String
    let start: (place: PhotoPlace, zoom: Double)?
    let go: MapGo?
    let you: PhotoPlace?
    let highlight: MapHighlight?
    let pins: Bool
    /// How much of its foot the list under it is slid over (`MapGrip`): what's in view is what shows.
    var covered: CGFloat = 0
    let onView: (MapBounds) -> Void
    /// A pin pressed, or a cluster whose points are all at one spot.
    let onOpen: (MapCluster) -> Void
    let onProblem: (Bool) -> Void

    /// Where each place's map was left, while the app stays open.
    @MainActor static var left: [String: MKMapRect] = [:]

    @MainActor func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor
    private func make(_ c: Coordinator) -> SizedMapView {
        let map = SizedMapView(frame: .zero)
        map.delegate = c
        map.isPitchEnabled = false
        map.isRotateEnabled = false
        map.showsCompass = false
        c.map = map
        look.apply(to: map, places: false)
        c.look = look
        map.onSized = { [weak c] in c?.open() }
        return map
    }

    #if os(macOS)
    @MainActor
    private func makeHost(_ c: Coordinator) -> MacMapHostView {
        let map = make(c)
        let host = MacMapHostView(mapView: map)
        c.pinOverlay = host.pinOverlay
        host.onLayout = { [weak c] in c?.repositionMacPins() }
        host.pinOverlay.onSelectCluster = { [weak c] cluster in c?.selectCluster(cluster) }
        host.pinOverlay.onAppearanceChanged = { [weak c] in c?.invalidateMacPins() }
        return host
    }
    #endif

    @MainActor
    final class Coordinator: NSObject, MKMapViewDelegate {
        var parent: MapCanvas
        weak var map: SizedMapView?
        #if os(macOS)
        weak var pinOverlay: MacMapPinOverlayView?
        #endif
        var look: MapLook?
        private var opened = false
        private var shownVersion = -1
        private var shownPins: Bool?
        private var went: UUID?
        private var heat: HeatOverlay?
        private var reheat: Task<Void, Never>?
        private var pins: [String: PinAnnotation] = [:]
        private var you: SpotAnnotation?
        private var spots: [SpotAnnotation] = []
        private var shownHighlight: MapHighlight?
        /// The stretch of the map its pins are made for, wider than what's in view.
        private var covered: (rect: MKMapRect, zoom: Int)?
        /// Opened before the entries had come (a first sync): fitted once they come.
        private var fitLater = false

        init(_ parent: MapCanvas) { self.parent = parent }

        func open() {
            guard let map else { return }
            let size = map.bounds.size
            if let start = parent.start {
                map.setVisibleMapRect(WebZoom.rect(start.place, zoom: start.zoom, in: size), animated: false)
            } else if let was = MapCanvas.left[parent.keep] {
                map.setVisibleMapRect(was, animated: false)
            } else {
                fitLater = parent.clusters.points.isEmpty
                map.setVisibleMapRect(WebZoom.fit(parent.clusters, in: size), animated: false)
            }
            went = parent.go?.n
            opened = true
            update()
            report()
        }

        func update() {
            guard opened, let map else { return }
            keepCredits(map)
            if look != parent.look {
                look = parent.look
                parent.look.apply(to: map, places: false)
                #if os(macOS)
                covered = nil
                #endif
            }
            let changed = shownVersion != parent.version
            if changed {
                if let heat { map.removeOverlay(heat) }
                heat = parent.clusters.points.isEmpty ? nil : HeatOverlay(parent.clusters.points.map(\.place), view: shownRect(map))
                if let heat { map.addOverlay(heat, level: .aboveRoads) }
            }
            if changed || shownPins != parent.pins {
                shownVersion = parent.version
                shownPins = parent.pins
                covered = nil
            }
            if changed, fitLater, !parent.clusters.points.isEmpty {
                fitLater = false
                map.setVisibleMapRect(WebZoom.fit(parent.clusters, in: map.bounds.size), animated: false)
            }
            if let go = parent.go, go.n != went {
                went = go.n
                fitLater = false
                move(map, go.to)
            }
            if you?.spot.place != parent.you {
                if let you { map.removeAnnotation(you) }
                you = parent.you.map { SpotAnnotation(MapHighlight.Spot(id: "you", place: $0), you: true) }
                if let you { map.addAnnotation(you) }
            }
            drawPins()
            drawHighlight()
        }

        private func move(_ map: MKMapView, _ to: MapGo.To) {
            switch to {
            case .fit:
                map.setVisibleMapRect(WebZoom.fit(parent.clusters, in: map.bounds.size), animated: true)
            case .place(let place, let zoom):
                map.setVisibleMapRect(WebZoom.rect(place, zoom: zoom, in: map.bounds.size), animated: true)
            case .zoom(let by):
                let mid = map.centerCoordinate
                map.setVisibleMapRect(WebZoom.rect(PhotoPlace(lat: mid.latitude, lng: mid.longitude), zoom: min(19, max(0, WebZoom.of(map) + by)), in: map.bounds.size), animated: true)
            }
        }

        private func report() {
            guard opened, let map else { return }
            MapCanvas.left[parent.keep] = map.visibleMapRect
            let r = map.region, shown = shownRect(map)
            parent.onView(MapBounds(
                west: r.center.longitude - r.span.longitudeDelta / 2, south: MKMapPoint(x: shown.midX, y: shown.maxY).coordinate.latitude,
                east: r.center.longitude + r.span.longitudeDelta / 2, north: r.center.latitude + r.span.latitudeDelta / 2))
        }

        /// What shows of the map, above the list slid over it.
        private func shownRect(_ map: MKMapView) -> MKMapRect {
            let v = map.visibleMapRect, h = Double(map.bounds.height)
            guard h > 0, parent.covered > 0 else { return v }
            return MKMapRect(x: v.minX, y: v.minY, width: v.width, height: v.height * max(0.05, 1 - Double(parent.covered) / h))
        }

        /// Apple's name and its Legal link stay along the foot of what shows.
        private func keepCredits(_ map: MKMapView) {
            #if os(macOS)
            if map.additionalSafeAreaInsets.bottom != parent.covered { map.additionalSafeAreaInsets.bottom = parent.covered }
            #else
            if map.layoutMargins.bottom != parent.covered { map.layoutMargins.bottom = parent.covered }
            #endif
        }

        /// The pins for the stretch in view and a screen around it; those still there stay as they are.
        private func drawPins() {
            guard let map else { return }
            let view = map.visibleMapRect, zoom = WebZoom.of(map), z = min(18, max(0, Int(zoom.rounded(.down))))
            if let covered, covered.zoom == z, covered.rect.contains(view) {
                #if os(macOS)
                repositionMacPins()
                #endif
                return
            }
            let rect = view.insetBy(dx: -view.width / 2, dy: -view.height / 2)
            covered = (rect, z)
            var visibleClusters: [MapCluster] = []
            var next: [String: PinAnnotation] = [:]
            var new: [PinAnnotation] = []
            if parent.pins {
                let world = MKMapSize.world.width
                for c in parent.clusters.at(zoom: zoom) {
                    let p = MKMapPoint(CLLocationCoordinate2D(latitude: c.place.lat, longitude: c.place.lng))
                    // The map goes round: what's just past the date line is in view too.
                    guard rect.contains(p) || rect.contains(MKMapPoint(x: p.x + world, y: p.y)) || rect.contains(MKMapPoint(x: p.x - world, y: p.y)) else { continue }
                    visibleClusters.append(c)
                    #if !os(macOS)
                    if let was = pins[c.id], was.cluster == c { next[c.id] = was } else {
                        let pin = PinAnnotation(c)
                        next[c.id] = pin
                        new.append(pin)
                    }
                    #endif
                }
            }
            #if os(macOS)
            pinOverlay?.sync(clusters: visibleClusters, map: map, model: parent.model)
            #else
            map.removeAnnotations(pins.values.filter { next[$0.cluster.id] !== $0 })
            map.addAnnotations(new)
            pins = next
            #endif
        }

        #if os(macOS)
        func repositionMacPins() {
            guard let map else { return }
            pinOverlay?.reposition(using: map)
        }

        func invalidateMacPins() {
            guard opened else { return }
            covered = nil
            drawPins()
        }
        #endif

        func selectCluster(_ c: MapCluster) {
            guard let map else { return }
            if c.count > 1, let zoom = parent.clusters.splitZoom(c, from: WebZoom.of(map)) {
                move(map, .place(c.place, zoom: min(zoom + 0.5, 18.5)))
            } else {
                parent.onOpen(c)
            }
        }

        private func drawHighlight() {
            guard let map, shownHighlight != parent.highlight else { return }
            shownHighlight = parent.highlight
            map.removeAnnotations(spots)
            spots = (parent.highlight?.spots ?? []).map { SpotAnnotation($0, you: false) }
            map.addAnnotations(spots)
        }

        func mapViewDidChangeVisibleRegion(_ mapView: MKMapView) { if opened { drawPins() } }
        func mapView(_ mapView: MKMapView, regionDidChangeAnimated animated: Bool) {
            // After the view's own update, as it may be one that moved the map.
            Task { self.report() }
            reheat?.cancel()
            reheat = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(120))
                guard !Task.isCancelled, let self, let map = self.map, let heat = self.heat else { return }
                if heat.show(self.shownRect(map)) { (map.renderer(for: heat) as? HeatRenderer)?.setNeedsDisplay() }
            }
        }
        func mapViewDidFailLoadingMap(_ mapView: MKMapView, withError error: Error) { Task { self.parent.onProblem(true) } }
        func mapViewDidFinishLoadingMap(_ mapView: MKMapView) { Task { self.parent.onProblem(false) } }

        func mapView(_ mapView: MKMapView, rendererFor overlay: MKOverlay) -> MKOverlayRenderer { HeatRenderer(overlay: overlay) }

        func mapView(_ mapView: MKMapView, viewFor annotation: MKAnnotation) -> MKAnnotationView? {
            if let spot = annotation as? SpotAnnotation {
                let view = mapView.dequeueReusableAnnotationView(withIdentifier: "spot") as? SpotView ?? SpotView(annotation: spot, reuseIdentifier: "spot")
                view.annotation = spot
                view.show(spot, model: parent.model)
                return view
            }
            guard let pin = annotation as? PinAnnotation else { return nil }
            let view = mapView.dequeueReusableAnnotationView(withIdentifier: "pin") as? PinView ?? PinView(annotation: pin, reuseIdentifier: "pin")
            view.annotation = pin
            view.show(pin.cluster, model: parent.model)
            return view
        }

        func mapView(_ mapView: MKMapView, didSelect view: MKAnnotationView) {
            guard let pin = view.annotation as? PinAnnotation else { return }
            mapView.deselectAnnotation(pin, animated: false)
            selectCluster(pin.cluster)
        }
    }
}

#if os(macOS)
extension MapCanvas: NSViewRepresentable {
    func makeNSView(context: Context) -> MacMapHostView { makeHost(context.coordinator) }
    func updateNSView(_ host: MacMapHostView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.update()
    }
}

/// Hosts `SizedMapView` beneath a flipped, hit-test-passthrough `MacMapPinOverlayView` so macOS renders the exact
/// same `PinFace` photo clusters as iOS in both live MapKit and AppKit `cacheDisplay` snapshots.
@MainActor
final class MacMapHostView: NSView {
    let mapView: SizedMapView
    let pinOverlay: MacMapPinOverlayView
    var onLayout: (() -> Void)?

    init(mapView: SizedMapView) {
        self.mapView = mapView
        self.pinOverlay = MacMapPinOverlayView(frame: .zero)
        super.init(frame: .zero)
        clipsToBounds = true
        addSubview(mapView)
        addSubview(pinOverlay)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        mapView.frame = bounds
        pinOverlay.frame = bounds
        onLayout?()
    }
}

@MainActor
final class MacMapPinOverlayView: NSView {
    var onSelectCluster: ((MapCluster) -> Void)?
    var onAppearanceChanged: (() -> Void)?
    private var viewsById: [String: MacMapPinItemView] = [:]

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        clipsToBounds = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        onAppearanceChanged?()
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard bounds.contains(convert(point, from: superview)) else { return nil }
        for sub in subviews.reversed() {
            let local = sub.convert(point, from: superview)
            if sub.bounds.contains(local) {
                return sub
            }
        }
        return nil
    }

    func sync(clusters: [MapCluster], map: MKMapView, model: AppModel) {
        let dark = (window?.effectiveAppearance ?? effectiveAppearance).bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let scale = window?.backingScaleFactor ?? 2
        let ordered = clusters.sorted { $0.count < $1.count }
        var next: [String: MacMapPinItemView] = [:]
        for c in ordered {
            if let existing = viewsById[c.id], existing.cluster == c, existing.renderedDark == dark {
                next[c.id] = existing
            } else {
                let item = MacMapPinItemView(cluster: c, dark: dark, scale: scale, model: model) { [weak self] picked in
                    self?.onSelectCluster?(picked)
                }
                next[c.id] = item
            }
        }
        for (id, old) in viewsById where next[id] !== old {
            old.cancel()
            old.removeFromSuperview()
        }
        for c in ordered {
            guard let item = next[c.id] else { continue }
            if item.superview == nil {
                addSubview(item)
            }
        }
        viewsById = next
        reposition(using: map)
    }

    func reposition(using map: MKMapView) {
        guard bounds.width > 0, bounds.height > 0 else { return }
        for item in viewsById.values {
            let coord = CLLocationCoordinate2D(latitude: item.cluster.place.lat, longitude: item.cluster.place.lng)
            let pt = map.convert(coord, toPointTo: self)
            let yOffset: CGFloat = (item.cluster.count == 1 && item.cluster.points[0].kind == .entry) ? -17 : 0
            let sz = item.bounds.size
            item.frame = CGRect(x: pt.x - sz.width / 2, y: pt.y + yOffset - sz.height / 2, width: sz.width, height: sz.height)
        }
    }
}

@MainActor
private final class MacMapPinItemView: NSView {
    let cluster: MapCluster
    let renderedDark: Bool
    private let imageView = NSImageView()
    private let onTap: (MapCluster) -> Void
    private var thumbTask: Task<Void, Never>?

    init(cluster: MapCluster, dark: Bool, scale: CGFloat, model: AppModel, onTap: @escaping (MapCluster) -> Void) {
        self.cluster = cluster
        self.renderedDark = dark
        self.onTap = onTap
        super.init(frame: .zero)
        let first = cluster.points[0]
        let label = cluster.count > 1 ? "\(cluster.count) here: zoom in" : first.isVideo ? "Video: open" : first.kind == .photo ? "Photo: open" : "Entry: open"
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(label)
        imageView.imageScaling = .scaleProportionallyDown
        addSubview(imageView)
        render(photo: nil, dark: dark, scale: scale)
        if let thumb = cluster.face?.thumb {
            thumbTask = Task { @MainActor [weak self] in
                guard let photo = await Attachments.shared.thumbnail(thumb, pixels: 200, model: model),
                      let self, !Task.isCancelled else { return }
                self.render(photo: photo, dark: dark, scale: self.window?.backingScaleFactor ?? scale)
            }
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func cancel() {
        thumbTask?.cancel()
        thumbTask = nil
    }

    private func render(photo: PlatformImage?, dark: Bool, scale: CGFloat) {
        let safeScale = max(1, scale)
        let renderer = ImageRenderer(content: PinFace(cluster: cluster, photo: photo).environment(\.colorScheme, dark ? .dark : .light))
        renderer.scale = safeScale
        if let cg = renderer.cgImage {
            let ptSize = CGSize(width: CGFloat(cg.width) / safeScale, height: CGFloat(cg.height) / safeScale)
            let img = NSImage(cgImage: cg, size: ptSize)
            imageView.image = img
            imageView.frame = CGRect(origin: .zero, size: ptSize)
            let center = CGPoint(x: frame.midX, y: frame.midY)
            frame = CGRect(x: center.x - ptSize.width / 2, y: center.y - ptSize.height / 2, width: ptSize.width, height: ptSize.height)
            needsDisplay = true
        }
    }

    override func mouseDown(with event: NSEvent) {}

    override func mouseUp(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        if bounds.contains(local) {
            onTap(cluster)
        }
    }
}
#else
extension MapCanvas: UIViewRepresentable {
    func makeUIView(context: Context) -> SizedMapView { make(context.coordinator) }
    func updateUIView(_ map: SizedMapView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.update()
    }
}
#endif

// MARK: - Pins

final class PinAnnotation: NSObject, MKAnnotation {
    let cluster: MapCluster
    let coordinate: CLLocationCoordinate2D

    init(_ cluster: MapCluster) {
        self.cluster = cluster
        coordinate = CLLocationCoordinate2D(latitude: cluster.place.lat, longitude: cluster.place.lng)
    }
}

/// A cluster, an entry's pin or a photo, drawn once as a picture: hundreds move with the map, and a live view in each
/// would lag behind it.
final class PinView: MKAnnotationView {
    private var showing: String?
    #if os(macOS)
    private let badgeView = NSImageView()
    #endif

    func show(_ c: MapCluster, model: AppModel) {
        let first = c.points[0]
        let label = c.count > 1 ? "\(c.count) here: zoom in" : first.isVideo ? "Video: open" : first.kind == .photo ? "Photo: open" : "Entry: open"
        #if os(macOS)
        setAccessibilityLabel(label)
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        #else
        isAccessibilityElement = true
        accessibilityLabel = label
        let dark = traitCollection.userInterfaceStyle == .dark
        #endif
        canShowCallout = false
        displayPriority = .required
        collisionMode = .none
        zPriority = MKAnnotationViewZPriority(rawValue: Float(min(900, 400 + c.count)))
        showing = c.id
        draw(c, nil, dark)
        guard let thumb = c.face?.thumb else { return }
        Task {
            guard let photo = await Attachments.shared.thumbnail(thumb, pixels: 200, model: model), showing == c.id else { return }
            draw(c, photo, dark)
        }
    }

    private func draw(_ c: MapCluster, _ photo: PlatformImage?, _ dark: Bool) {
        let renderer = ImageRenderer(content: PinFace(cluster: c, photo: photo).environment(\.colorScheme, dark ? .dark : .light))
        #if os(macOS)
        renderer.scale = window?.backingScaleFactor ?? 2
        if let rendered = renderer.nsImage {
            // Mount an NSImageView subview with explicit frame sizing so macOS renders cluster pins reliably in both
            // live MapKit and AppKit `cacheDisplay` snapshots (matching `SpotView`).
            image = nil
            badgeView.image = rendered
            badgeView.imageScaling = .scaleNone
            badgeView.frame = CGRect(origin: .zero, size: rendered.size)
            frame.size = rendered.size
            if badgeView.superview == nil { addSubview(badgeView) }
        }
        #else
        renderer.scale = max(2, traitCollection.displayScale)
        image = renderer.uiImage
        #endif
        // An entry's pin points at its place; the rest sit on theirs.
        centerOffset = CGPoint(x: 0, y: c.count == 1 && c.points[0].kind == .entry ? -17 : 0)
    }
}

private struct PinFace: View {
    let cluster: MapCluster
    let photo: PlatformImage?

    var body: some View {
        let size = min(64, 34 + log2(Double(cluster.count)) * 4)
        Group {
            if cluster.count == 1, cluster.points[0].kind == .entry, cluster.points[0].isLive {
                let liveGreen = Color(red: 0.133, green: 0.773, blue: 0.369)
                ZStack {
                    Circle().fill(liveGreen.opacity(0.28)).frame(width: 40, height: 40).offset(y: -4)
                    PinShape().fill(.white)
                    PinShape().fill(liveGreen).padding(3)
                    Circle().fill(.white).frame(width: 9, height: 9).offset(y: -4)
                }
                .frame(width: 30, height: 38)
            } else if cluster.count == 1, cluster.points[0].kind == .entry {
                ZStack {
                    PinShape().fill(.white)
                    PinShape().fill(Theme.accent).padding(3)
                    Circle().fill(.white).frame(width: 8, height: 8).offset(y: -4)
                }
                .frame(width: 26, height: 34)
            } else if cluster.count == 1 {
                square(52)
            } else if cluster.hasPhotos {
                square(size + 16).overlay(alignment: .topTrailing) {
                    Text(count).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.onAccent)
                        .padding(.horizontal, 6).frame(minWidth: 22, minHeight: 22)
                        .background(Capsule().fill(Theme.accent))
                        .offset(x: 8, y: -8)
                }
            } else {
                Text(count).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.onAccent)
                    .frame(width: size, height: size)
                    .background(Circle().fill(Theme.accent))
                    .overlay(Circle().strokeBorder(.white, lineWidth: 3))
            }
        }
        .compositingGroup()
        .shadow(color: .black.opacity(0.3), radius: 3, y: 2)
        // The same all round, so it stays in the middle of its place.
        .padding(14)
    }

    private var count: String { cluster.count >= 1000 ? String(format: "%.1fk", Double(cluster.count) / 1000) : String(cluster.count) }

    private func square(_ side: CGFloat) -> some View {
        ZStack {
            Theme.sunken
            if let photo { Image(platform: photo).resizable().scaledToFill() } else { Image(systemName: "photo").foregroundStyle(Theme.muted) }
        }
        .frame(width: side, height: side)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.white, lineWidth: 3))
    }
}

/// A map pin: round, coming to a point at its foot.
private struct PinShape: Shape {
    func path(in r: CGRect) -> Path {
        let radius = r.width / 2, mid = CGPoint(x: r.midX, y: r.minY + radius)
        var p = Path()
        p.addArc(center: mid, radius: radius, startAngle: .degrees(140), endAngle: .degrees(40), clockwise: false)
        p.addLine(to: CGPoint(x: r.midX, y: r.maxY))
        p.closeSubpath()
        return p
    }
}

final class SpotAnnotation: NSObject, MKAnnotation {
    let spot: MapHighlight.Spot
    let you: Bool
    let coordinate: CLLocationCoordinate2D

    init(_ spot: MapHighlight.Spot, you: Bool) {
        self.spot = spot
        self.you = you
        coordinate = CLLocationCoordinate2D(latitude: spot.place.lat, longitude: spot.place.lng)
    }
}

/// Where the device is, or what the list under the map points at: a live view, as it pulses.
final class SpotView: MKAnnotationView {
    #if os(macOS)
    private let host = NSHostingView(rootView: AnyView(EmptyView()))
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    #else
    private let host = UIHostingController(rootView: AnyView(EmptyView()))
    #endif

    func show(_ a: SpotAnnotation, model: AppModel) {
        let face = AnyView(SpotFace(thumb: a.spot.thumb, you: a.you).environment(model).id(a.spot))
        let box = CGRect(x: 0, y: 0, width: 110, height: 110)
        frame.size = box.size
        displayPriority = .required
        collisionMode = .none
        zPriority = a.you ? .init(rawValue: 950) : .max
        host.rootView = face
        #if os(macOS)
        setAccessibilityLabel(a.you ? "Your current location" : "Highlighted place")
        host.frame = box
        if host.superview == nil { addSubview(host) }
        #else
        isUserInteractionEnabled = false
        isAccessibilityElement = a.you
        accessibilityLabel = "Your current location"
        host.view.frame = box
        host.view.backgroundColor = .clear
        if host.view.superview == nil { addSubview(host.view) }
        #endif
    }
}

private struct SpotFace: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var still
    let thumb: String?
    let you: Bool
    @State private var photo: PlatformImage?
    @State private var out = false

    var body: some View {
        ZStack {
            if you {
                Circle().fill(Color.blue.opacity(0.28)).frame(width: 28, height: 28)
                Circle().fill(.blue).frame(width: 16, height: 16).overlay(Circle().strokeBorder(.white, lineWidth: 3)).shadow(radius: 3, y: 1)
            } else {
                let side: CGFloat = thumb == nil ? 36 : 68
                RoundedRectangle(cornerRadius: thumb == nil ? 18 : 16).strokeBorder(Theme.accent, lineWidth: 2.5)
                    .frame(width: side, height: side)
                    .scaleEffect(out ? 1.5 : 0.8)
                    .opacity(still ? 0.55 : out ? 0 : 0.9)
                if thumb == nil {
                    Circle().fill(Theme.accent).frame(width: 18, height: 18).overlay(Circle().strokeBorder(.white, lineWidth: 3)).shadow(radius: 4, y: 2)
                } else {
                    ZStack {
                        Theme.sunken
                        if let photo { Image(platform: photo).resizable().scaledToFill() }
                    }
                    .frame(width: 52, height: 52)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.white, lineWidth: 3))
                    .padding(3)
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.accent, lineWidth: 3))
                    .shadow(radius: 5, y: 3)
                }
            }
        }
        .frame(width: 110, height: 110)
        .task {
            if !you, !still { withAnimation(.easeOut(duration: 1.3).repeatForever(autoreverses: false)) { out = true } }
            if let thumb { photo = await Attachments.shared.thumbnail(thumb, pixels: 200, model: model) }
        }
    }
}

// MARK: - Heat map

/// Where most was written, as a glow: the web's heat map (MapLibre's), worked out the same way. Its red is the busiest
/// place in view, as the web's (`Heat.peak`): worked out once the map's settled, and drawn again if it's changed, so
/// every tile is drawn to the same scale.
final class HeatOverlay: NSObject, MKOverlay, @unchecked Sendable {
    let coordinate = CLLocationCoordinate2D(latitude: 0, longitude: 0)
    let boundingMapRect = MKMapRect.world
    private let points: [MKMapPoint]
    /// The tiles are drawn on several threads at once.
    private let lock = NSLock()
    private var view: MKMapRect
    /// By the scale they're drawn at: the spots, and the busiest in view.
    private var spots: [Double: [HeatSpot]] = [:]
    private var peaks: [Double: Double] = [:]
    /// What the tiles drawn since the map last settled were drawn to, by scale.
    private var drawn: [Double: Double] = [:]

    init(_ places: [PhotoPlace], view: MKMapRect) {
        points = places.map { MKMapPoint(CLLocationCoordinate2D(latitude: $0.lat, longitude: $0.lng)) }
        self.view = view
    }

    /// The map's zoom (as MapLibre counts it) for a scale, in points on screen to the map's own.
    static func zoom(_ scale: Double) -> Double { log2(scale * MKMapSize.world.width / 512) }
    static func radius(_ scale: Double) -> Double { HeatRenderer.between(zoom(scale), [(0, 12), (5, 20), (11, 34), (16, 44)]) }

    /// The points as the web's heat map has them: grouped 8 points apart, each group counting for the root of how
    /// many it has, so a thousand at one place are a hot spot without making the rest of the map pale. In points.
    func spots(at scale: Double) -> [HeatSpot] {
        lock.lock(); defer { lock.unlock() }
        return spotsLocked(scale)
    }

    private func spotsLocked(_ scale: Double) -> [HeatSpot] {
        if let had = spots[scale] { return had }
        struct Cell: Hashable { let x: Int; let y: Int }
        var cells: [Cell: (x: Double, y: Double, n: Double)] = [:]
        for p in points {
            let x = p.x * scale, y = p.y * scale
            let cell = Cell(x: Int((x / 8).rounded(.down)), y: Int((y / 8).rounded(.down)))
            let was = cells[cell] ?? (0, 0, 0)
            cells[cell] = (was.x + x, was.y + y, was.n + 1)
        }
        let made = cells.values.map { HeatSpot(x: $0.x / $0.n, y: $0.y / $0.n, weight: $0.n.squareRoot()) }
        if spots.count > 6 { spots = [:]; peaks = [:] }
        spots[scale] = made
        return made
    }

    /// How strong the glow is drawn at a scale: the busiest place in view is red.
    func intensity(at scale: Double) -> Double {
        lock.lock(); defer { lock.unlock() }
        let peak = peakLocked(scale, view)
        drawn[scale] = peak
        return peak > 0 ? 1 / peak : 1
    }

    private func peakLocked(_ scale: Double, _ view: MKMapRect) -> Double {
        if MKMapRectEqualToRect(view, self.view), let had = peaks[scale] { return had }
        let shown = MKMapRect(x: view.minX * scale, y: view.minY * scale, width: view.width * scale, height: view.height * scale)
        let peak = Heat.peak(spotsLocked(scale), radius: Self.radius(scale)) { shown.contains(MKMapPoint(x: $0.x, y: $0.y)) }
        if MKMapRectEqualToRect(view, self.view) { peaks[scale] = peak }
        return peak
    }

    /// What's in view once the map's settled. Whether any tile drawn since it last settled was drawn to a scale more
    /// than a little off what it now is (some are drawn on the way, at other zooms), so they're all drawn again.
    func show(_ next: MKMapRect) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if !MKMapRectEqualToRect(next, view) { view = next; peaks = [:] }
        let off = drawn.contains { scale, was in
            let now = peakLocked(scale, view)
            return abs(now - was) > max(was, now) * 0.02
        }
        drawn = [:]
        return off
    }
}

final class HeatRenderer: MKOverlayRenderer {
    /// A value between the stops given for each zoom.
    static func between(_ z: Double, _ stops: [(Double, Double)]) -> Double {
        guard let after = stops.firstIndex(where: { z < $0.0 }) else { return stops[stops.count - 1].1 }
        guard after > 0 else { return stops[0].1 }
        let (a, b) = (stops[after - 1], stops[after])
        return a.1 + (b.1 - a.1) * (z - a.0) / (b.0 - a.0)
    }

    /// The glow's color at each of 1024 strengths, as the web's: blue, cyan, green, yellow, orange and red, so a place
    /// shows how many times less it has than the busiest. Red, green, blue and how solid.
    private static let ramp: [(Double, Double, Double, Double)] = {
        let stops: [(Double, [Double])] = [
            (0, [70, 90, 255, 0]), (0.015, [70, 90, 255, 0.7]), (0.05, [0, 180, 255, 0.75]), (0.12, [20, 205, 120, 0.8]),
            (0.28, [255, 225, 40, 0.85]), (0.55, [255, 135, 20, 0.88]), (1, [225, 20, 35, 0.92]),
        ]
        return (0...1023).map { i in
            let at = Double(i) / 1023
            let c = (0..<4).map { k in between(at, stops.map { ($0.0, $0.1[k]) }) }
            return (c[0], c[1], c[2], c[3])
        }
    }()

    override func draw(_ mapRect: MKMapRect, zoomScale: MKZoomScale, in ctx: CGContext) {
        guard let heat = overlay as? HeatOverlay else { return }
        let scale = Double(zoomScale) / Double(contentScaleFactor)
        let z = HeatOverlay.zoom(scale)
        let radius = HeatOverlay.radius(scale)
        let strength = heat.intensity(at: scale) * Heat.atCenter
        let solid = Self.between(z, [(0, 0.88), (10, 0.8), (15, 0.65)])
        let cell = 1 / scale
        let w = max(1, Int((mapRect.width / cell).rounded())), h = max(1, Int((mapRect.height / cell).rounded()))
        guard w <= 4096, h <= 4096 else { return }
        let reach = Int(radius.rounded(.up))
        let left = mapRect.minX * scale, top = mapRect.minY * scale
        var weights: [Int: Float] = [:]
        let stride = w + 2 * reach + 2
        for s in heat.spots(at: scale) {
            let x = Int((s.x - left).rounded(.down)) + reach, y = Int((s.y - top).rounded(.down)) + reach
            guard x >= 0, y >= 0, x < w + 2 * reach + 1, y < h + 2 * reach + 1 else { continue }
            weights[y * stride + x, default: 0] += Float(s.weight)
        }
        guard !weights.isEmpty else { return }
        let side = 2 * reach + 1
        let kernel = (0..<side * side).map { i -> Float in
            let dx = Double(i % side - reach) / radius, dy = Double(i / side - reach) / radius
            let far = dx * dx + dy * dy
            return far < 1 ? Float(strength * exp(-4.5 * far)) : 0
        }
        var density = [Float](repeating: 0, count: w * h)
        for (key, n) in weights {
            let cx = key % stride - reach, cy = key / stride - reach
            for y in max(0, cy - reach)..<max(max(0, cy - reach), min(h, cy + reach + 1)) {
                for x in max(0, cx - reach)..<max(max(0, cx - reach), min(w, cx + reach + 1)) {
                    density[y * w + x] += n * kernel[(y - cy + reach) * side + x - cx + reach]
                }
            }
        }
        var pixels = [UInt8](repeating: 0, count: w * h * 4)
        for y in 0..<h {
            for x in 0..<w {
                let c = Self.ramp[min(1023, Int(density[y * w + x] * 1023))]
                let a = c.3 * solid
                guard a > 0 else { continue }
                // Foot first: a picture is drawn from its foot up.
                let i = ((h - 1 - y) * w + x) * 4
                pixels[i] = UInt8(c.0 * a)
                pixels[i + 1] = UInt8(c.1 * a)
                pixels[i + 2] = UInt8(c.2 * a)
                pixels[i + 3] = UInt8(255 * a)
            }
        }
        guard let data = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(
                width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue), provider: data, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
        else { return }
        ctx.interpolationQuality = .high
        ctx.draw(image, in: rect(for: mapRect))
    }
}
