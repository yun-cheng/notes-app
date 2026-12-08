import Foundation
import NotesKit
import Observation

/// The world's towns, to name places on the device (`Gazetteer`): the web's own list, in the app, read the first time a
/// place is named.
@MainActor
@Observable
final class PlaceNames {
    static let shared = PlaceNames()
    private(set) var towns: Gazetteer?
    @ObservationIgnored private var loading = false
    /// Names already found, as a page of bubbles asks for the same few again and again.
    @ObservationIgnored private var named: [PhotoPlace: String] = [:]

    /// The towns once they're read; asking has them read.
    var ready: Gazetteer? {
        if towns == nil, !loading {
            loading = true
            Task {
                towns = await Task.detached(priority: .userInitiated) {
                    guard let url = Bundle.main.url(forResource: "cities", withExtension: "tsv"), let text = try? String(contentsOf: url, encoding: .utf8) else { return Gazetteer("") }
                    return Gazetteer(text)
                }.value
            }
        }
        return towns
    }

    /// "Kyoto, Japan" for where something was written or taken; nil until the towns are read, or far from any.
    func name(_ place: PhotoPlace) -> String? {
        guard let towns = ready else { return nil }
        if let was = named[place] { return was.isEmpty ? nil : was }
        let name = towns.nearest(place)?.label() ?? ""
        if named.count > 5000 { named = [:] }
        named[place] = name
        return name.isEmpty ? nil : name
    }

    /// What a place is called: its own name, else its town's, else its coordinates.
    func name(_ location: CardLocation) -> String {
        location.label.flatMap { $0.isEmpty ? nil : $0 } ?? name(location.place) ?? location.displayName
    }
}

extension CardLocation {
    var place: PhotoPlace { PhotoPlace(lat: lat, lng: lng) }
}

extension Town {
    var place: PhotoPlace { PhotoPlace(lat: lat, lng: lng) }
}

extension AppModel {
    /// Where a photo was taken: as this account knows it, else as an old block says.
    func place(ofPhoto id: String, facts: PhotoFacts?) -> PhotoPlace? { photoPlaces[id]?.place ?? facts?.place }
}
