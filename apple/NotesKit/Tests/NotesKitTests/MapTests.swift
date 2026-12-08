import Foundation
import Testing
@testable import NotesKit

struct MapTests {
    private let towns = Gazetteer("London\tGB\t51.51\t-0.13\nKyoto\tJP\t35.02\t135.75\nBrixton\tGB\t51.46\t-0.11\nUji\tJP\t34.89\t135.80\nLisbon\tPT\t38.72\t-9.14\nŁódź\tPL\t51.77\t19.46\n")

    private func at(_ day: String) -> Int64 { Int64(DateKey.date(day)!.timeIntervalSince1970 * 1000) }

    private func shot(_ id: String, _ lat: Double, _ lng: Double, taken: String? = nil) -> JSONValue {
        var attrs: [String: JSONValue] = ["id": .string(id), "place": ["lat": .double(lat), "lng": .double(lng)]]
        if let taken { attrs["taken"] = .string(taken) }
        return ["type": "photo", "attrs": .object(attrs)]
    }

    private func note(_ id: String, _ day: String, location: CardLocation? = nil, _ blocks: [JSONValue]) -> Card {
        var fields: [String: JSONValue] = [
            "type": "note", "title": "", "createdAt": .int(at(day)),
            "content": ["type": "doc", "content": .array(blocks)],
        ]
        if let location { fields["location"] = location.json }
        return Card(id: id, vaultId: "v", updatedAt: at(day), deleted: false, seq: 1, payload: fields)
    }

    @Test func namesAPlaceByItsTown() {
        #expect(towns.nearest(PhotoPlace(lat: 34.9671, lng: 135.7727))?.name == "Kyoto")
        #expect(towns.nearest(PhotoPlace(lat: 51.4613, lng: -0.1156))?.name == "Brixton")
        #expect(towns.nearest(PhotoPlace(lat: 51.49, lng: -0.12))?.name == "London")
        #expect(towns.nearest(PhotoPlace(lat: 0, lng: -30)) == nil)
        #expect(towns.city(PhotoPlace(lat: 51.4613, lng: -0.1156))?.name == "London")
        #expect(towns.find("KY").map(\.name) == ["Kyoto"])
        #expect(towns.find("lodz").map(\.name) == ["Łódź"])
        #expect(towns.find("l").isEmpty)
        #expect(towns.towns[1].label(Locale(identifier: "en")) == "Kyoto, Japan")
    }

    @Test func takesEntriesAndPhotosWithAPlace() {
        let kyoto = note("kyoto", "2026-11-27", location: CardLocation(lat: 34.97, lng: 135.77), [shot("torii", 34.9671, 135.7727, taken: "2026-11-26T07:12:00+09:00"), ["type": "photo", "attrs": ["id": "nowhere"]]])
        let copy = note("copy", "2026-11-20", [shot("torii", 34.9671, 135.7727)])
        let bad = note("bad", "2026-11-20", location: CardLocation(lat: 0, lng: 0), [shot("x", 91, 10)])
        let points = MapPoints.of([copy, bad, kyoto])
        #expect(points.map(\.id) == ["kyoto", "torii"])
        #expect(points.map(\.cardId) == ["kyoto", "kyoto"])
        #expect(points.map(\.day) == ["2026-11-27", "2026-11-26"])
        #expect(MapPoints.of([kyoto], show: .entries).map(\.id) == ["kyoto"])
        #expect(MapPoints.of([kyoto], show: .photos).map(\.id) == ["torii"])
        #expect(MapPoints.of([kyoto], range: ("2026-11-26", "2026-11-26")).map(\.id) == ["torii"])
        // Where this account knows it was taken wins over its block.
        let moved = MapPoints.of([copy], places: ["torii": KnownPhotoPlace(vaultId: "v", mine: true, place: PhotoPlace(lat: 38.71, lng: -9.13))])
        #expect(towns.places(of: moved).map(\.town.name) == ["Lisbon"])
    }

    @Test func tellsWhatsInView() {
        #expect(MapBounds(west: 130, south: 30, east: 140, north: 40).contains(PhotoPlace(lat: 35, lng: 135)))
        #expect(!MapBounds(west: 130, south: 30, east: 140, north: 40).contains(PhotoPlace(lat: 45, lng: 135)))
        #expect(MapBounds(west: 170, south: -20, east: 190, north: -10).contains(PhotoPlace(lat: -17, lng: -179)))
        #expect(MapBounds(west: -400, south: -80, east: 400, north: 80).contains(PhotoPlace(lat: 0, lng: 10)))
        #expect(MapBounds(around: [PhotoPlace(lat: 35, lng: 135), PhotoPlace(lat: 51, lng: -1)]) == MapBounds(west: -1, south: 35, east: 135, north: 51))
        #expect(MapBounds(around: []) == nil)
    }

    @Test func groupsWhatsNearEachOther() {
        let home = CardLocation(lat: 51.5, lng: -0.12)
        let cards = [
            note("a", "2026-11-03", location: home, []), note("b", "2026-11-02", location: home, []),
            note("near", "2026-11-01", location: CardLocation(lat: 51.501, lng: -0.12), []), note("kyoto", "2026-10-01", location: CardLocation(lat: 35, lng: 135.7), []),
        ]
        let clusters = MapClusters(MapPoints.of(cards))
        #expect(clusters.at(zoom: 0.4).map(\.id) == ["a+3", "kyoto"])
        #expect(abs(clusters.at(zoom: 0)[0].place.lat - 51.50033) < 0.0001)
        let split = clusters.splitZoom(clusters.at(zoom: 0)[0], from: 0)
        #expect(split != nil && clusters.at(zoom: split!).map(\.id) == ["a+2", "near", "kyoto"])
        // Two written at the very same spot never come apart.
        #expect(clusters.at(zoom: 20).map(\.count) == [2, 1, 1])
        #expect(clusters.splitZoom(clusters.at(zoom: 20)[0], from: 3) == nil)
    }

    @Test func findsTripsAwayFromHome() {
        struct Shot { let id: String, day: String, place: PhotoPlace, favorite: Bool }
        let home = (1...6).map { Shot(id: "home\($0)", day: "2026-0\($0)-10", place: PhotoPlace(lat: 51.51, lng: -0.13), favorite: false) }
        let away = [("k1", "2026-04-02", false), ("k2", "2026-04-02", true), ("k3", "2026-04-03", false)].map { Shot(id: $0.0, day: $0.1, place: PhotoPlace(lat: 35.01, lng: 135.77), favorite: $0.2) }
        let trips = PhotoMemories.buildTrips(
            items: home + away, today: "2026-12-06", shotAt: { (day: $0.day, at: at($0.day)) }, placeOf: \.place,
            isVideo: { _ in false }, isFavorite: \.favorite, idOf: \.id, gazetteer: towns
        )
        #expect(trips.map(\.title) == ["Trip to Kyoto"])
        #expect(trips.first?.cover.id == "k2")
        #expect(trips.first?.items.count == 3)
        #expect(trips.first?.isTrip == true)
    }
}
