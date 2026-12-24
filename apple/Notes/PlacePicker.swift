import MapKit
import NotesKit
import SwiftUI

/// Where an entry was written, or a photo taken, set or moved by hand, as the web's: a map to press or drag a pin on, a
/// town to find and go to, and Use current location; Save keeps the pin, Remove takes the place off.
struct PlacePicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let title: String
    let prompt: String
    let initial: PhotoPlace?
    let save: (PhotoPlace?) -> Void
    @State private var at: PhotoPlace?
    @State private var go: MapGo?
    @State private var query = ""
    @State private var finding = false
    @FocusState private var searchFocused: Bool

    /// `doing` is what happened there: "written", "taken" or "shot".
    init(_ doing: String = "written", initial: PhotoPlace?, save: @escaping (PhotoPlace?) -> Void) {
        title = "Pick a place"
        #if os(macOS)
        prompt = "Click the map where it was \(doing), or find a town."
        #else
        prompt = "Press the map where it was \(doing), or find a town."
        #endif
        self.initial = initial
        self.save = save
        _at = State(initialValue: initial)
    }

    private var moved: Bool {
        guard let at else { return false }
        guard let initial else { return true }
        return abs(initial.lat - at.lat) > 1e-6 || abs(initial.lng - at.lng) > 1e-6
    }

    var body: some View {
        let found = PlaceNames.shared.ready?.find(query, limit: 5) ?? []
        #if os(macOS)
        VStack(spacing: 0) {
            HStack {
                Button("Cancel") { dismiss() }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Text(title).font(.headline).foregroundStyle(Theme.text)
                Spacer()
                Button("Save", action: commit)
                    .prominentOnAccent()
                    .controlSize(.small)
                    .disabled(!moved)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(Theme.surface)
            Divider()
            pickerContent(found: found)
        }
        .frame(minWidth: 560, idealWidth: 640, minHeight: 520, idealHeight: 600)
        #else
        NavigationStack {
            pickerContent(found: found)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save", action: commit)
                            .disabled(!moved)
                    }
                }
        }
        // A drag on the map moves the map, not the sheet.
        .interactiveDismissDisabled(moved)
        #endif
    }

    private func pickerContent(found: [Town]) -> some View {
        VStack(spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(Theme.muted)
                TextField("Find a town or city", text: $query).textFieldStyle(.plain).autocorrectionDisabled()
                    .focused($searchFocused)
                    .onSubmit { if let first = found.first { pick(first) } }
                if !query.isEmpty {
                    Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }.buttonStyle(.plain).foregroundStyle(Theme.muted).accessibilityLabel("Clear")
                }
            }
            .padding(.horizontal, 12).frame(minHeight: 38)
            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface).stroke(Theme.line))
            ZStack(alignment: .top) {
                PickerMap(at: $at, go: go, look: DisplayPrefs.shared.mapLook)
                if !found.isEmpty {
                    CappedScrollView(maxHeight: 210) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(found, id: \.rank) { town in
                                Button { pick(town) } label: {
                                    Text(town.label()).lineLimit(1).foregroundStyle(Theme.text).frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.horizontal, 12).padding(.vertical, 9).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(4)
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface).stroke(Theme.line).shadow(color: .black.opacity(0.16), radius: 8, y: 4))
                    .padding(8)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.line))
            HStack(spacing: 6) {
                if let at {
                    Text(PlaceNames.shared.name(at) ?? at.coordsLabel).lineLimit(1)
                    if let url = at.googleMapsURL {
                        Text("·")
                        Link("Open in Google Maps", destination: url).tint(Theme.accent).fixedSize()
                    }
                } else {
                    Text(prompt)
                }
                Spacer(minLength: 0)
            }
            .font(.subheadline).foregroundStyle(Theme.muted)
            HStack {
                Button(action: here) { Label(finding ? "Finding…" : "Use current location", systemImage: "location") }.disabled(finding)
                Spacer()
                if initial != nil { Button("Remove", role: .destructive) { save(nil); dismiss() } }
            }
            .buttonStyle(.bordered)
        }
        .padding(16)
        .background(Theme.bg)
    }

    private func commit() {
        if let at { save(PhotoPlace(lat: (at.lat * 1e6).rounded() / 1e6, lng: (at.lng * 1e6).rounded() / 1e6)) }
        dismiss()
    }

    private func pick(_ town: Town) {
        searchFocused = false
        query = ""
        at = town.place
        go = MapGo(to: .place(town.place, zoom: 12))
    }

    private func here() {
        finding = true
        Task {
            do {
                let place = try await LocationFetcher.shared.fetch(named: false).place
                at = place
                go = MapGo(to: .place(place, zoom: 15))
            } catch {
                model.say(error.localizedDescription)
            }
            finding = false
        }
    }
}

/// The picker's map: a pin where the place is, moved by pressing the map or dragging it.
private struct PickerMap {
    @Binding var at: PhotoPlace?
    let go: MapGo?
    let look: MapLook

    @MainActor func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor
    private func make(_ c: Coordinator) -> SizedMapView {
        let map = SizedMapView(frame: .zero)
        map.delegate = c
        map.isPitchEnabled = false
        map.isRotateEnabled = false
        #if os(macOS)
        map.showsZoomControls = true
        let press = NSClickGestureRecognizer(target: c, action: #selector(Coordinator.pressed(_:)))
        #else
        let press = UITapGestureRecognizer(target: c, action: #selector(Coordinator.pressed(_:)))
        #endif
        press.delegate = c
        map.addGestureRecognizer(press)
        look.apply(to: map, places: true)
        c.map = map
        map.onSized = { [weak c, weak map] in
            guard let c, let map else { return }
            map.setVisibleMapRect(WebZoom.rect(c.parent.at ?? PhotoPlace(lat: 30, lng: 10), zoom: c.parent.at == nil ? 2.2 : 13, in: map.bounds.size), animated: false)
            c.update()
        }
        return map
    }

    @MainActor
    final class Coordinator: NSObject, MKMapViewDelegate {
        var parent: PickerMap
        weak var map: SizedMapView?
        private var pin: MKPointAnnotation?
        private var went: UUID?

        init(_ parent: PickerMap) { self.parent = parent }

        func update() {
            guard let map, map.onSized == nil else { return }
            if let at = parent.at {
                let c = CLLocationCoordinate2D(latitude: at.lat, longitude: at.lng)
                if let pin {
                    if pin.coordinate.latitude != c.latitude || pin.coordinate.longitude != c.longitude { pin.coordinate = c }
                } else {
                    let made = MKPointAnnotation()
                    made.coordinate = c
                    pin = made
                    map.addAnnotation(made)
                }
            }
            if let go = parent.go, go.n != went {
                went = go.n
                if case .place(let place, let zoom) = go.to { map.setVisibleMapRect(WebZoom.rect(place, zoom: zoom, in: map.bounds.size), animated: true) }
            }
        }

        #if os(macOS)
        @objc func pressed(_ g: NSClickGestureRecognizer) { put(g.location(in: map)) }
        #else
        @objc func pressed(_ g: UITapGestureRecognizer) { put(g.location(in: map)) }
        #endif

        private func put(_ point: CGPoint) {
            guard let map else { return }
            let c = map.convert(point, toCoordinateFrom: map)
            guard CLLocationCoordinate2DIsValid(c) else { return }
            parent.at = PhotoPlace(lat: c.latitude, lng: c.longitude)
        }

        func mapView(_ mapView: MKMapView, viewFor annotation: MKAnnotation) -> MKAnnotationView? {
            let view = MKMarkerAnnotationView(annotation: annotation, reuseIdentifier: "pin")
            view.markerTintColor = PlatformColor(Theme.accent)
            view.isDraggable = true
            view.animatesWhenAdded = false
            return view
        }

        func mapView(_ mapView: MKMapView, annotationView view: MKAnnotationView, didChange newState: MKAnnotationView.DragState, fromOldState oldState: MKAnnotationView.DragState) {
            guard newState == .ending, let c = view.annotation?.coordinate else { return }
            parent.at = PhotoPlace(lat: c.latitude, lng: c.longitude)
        }
    }
}

#if os(macOS)
extension PickerMap.Coordinator: NSGestureRecognizerDelegate {
    /// A press on the zoom buttons or the pin is theirs.
    func gestureRecognizer(_ g: NSGestureRecognizer, shouldAttemptToRecognizeWith event: NSEvent) -> Bool {
        guard let map, let hit = map.hitTest(map.superview?.convert(event.locationInWindow, from: nil) ?? .zero) else { return true }
        var v: NSView? = hit
        while let here = v, here !== map { if here is NSControl || here is MKAnnotationView { return false }; v = here.superview }
        return true
    }
}

extension PickerMap: NSViewRepresentable {
    func makeNSView(context: Context) -> SizedMapView { make(context.coordinator) }
    func updateNSView(_ map: SizedMapView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.update()
    }
}
#else
extension PickerMap.Coordinator: UIGestureRecognizerDelegate {
    /// A press on the pin is its own, and a double press zooms.
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        var v = touch.view
        while let here = v { if here is MKAnnotationView { return false }; v = here.superview }
        return true
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRequireFailureOf other: UIGestureRecognizer) -> Bool {
        (other as? UITapGestureRecognizer)?.numberOfTapsRequired == 2
    }
}

extension PickerMap: UIViewRepresentable {
    func makeUIView(context: Context) -> SizedMapView { make(context.coordinator) }
    func updateUIView(_ map: SizedMapView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.update()
    }
}
#endif
