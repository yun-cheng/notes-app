import Foundation

/// What the Map shows, as the web's `mapPoints.ts`: each entry written somewhere, and each photo or video that says
/// where it was taken, as a point. A photo in an entry written there too is a point of its own.
public struct MapPoint: Sendable, Hashable, Identifiable {
    public enum Kind: Sendable, Hashable { case entry, photo }
    /// The entry's ID for an entry, the photo's for a photo.
    public let id: String
    public let kind: Kind
    public let cardId: String
    public let place: PhotoPlace
    /// When: the entry written, or the photo taken.
    public let at: Int64
    public let day: String
    /// What to show for it: a photo itself, or a video's still.
    public let thumb: String?
    public let vaultId: String
    public let isVideo: Bool
    public let isLive: Bool

    public init(id: String, kind: Kind, cardId: String, place: PhotoPlace, at: Int64, day: String, thumb: String?, vaultId: String, isVideo: Bool, isLive: Bool = false) {
        self.id = id
        self.kind = kind
        self.cardId = cardId
        self.place = place
        self.at = at
        self.day = day
        self.thumb = thumb
        self.vaultId = vaultId
        self.isVideo = isVideo
        self.isLive = isLive
    }
}

/// Which points the Map shows: both, or entries alone, or photos alone (its Show chip).
public enum MapShown: String, Sendable, Hashable, CaseIterable { case all, entries, photos }

/// The edges of a map in view; `west` past `east` is written as `east` beyond 180, where it crosses the date line.
public struct MapBounds: Sendable, Hashable {
    public var west: Double, south: Double, east: Double, north: Double

    public init(west: Double, south: Double, east: Double, north: Double) {
        self.west = west; self.south = south; self.east = east; self.north = north
    }

    /// The edges around every place; nil for none.
    public init?(around places: some Sequence<PhotoPlace>) {
        var b = MapBounds(west: 180, south: 90, east: -180, north: -90)
        var any = false
        for p in places {
            any = true
            b.west = min(b.west, p.lng); b.east = max(b.east, p.lng)
            b.south = min(b.south, p.lat); b.north = max(b.north, p.lat)
        }
        guard any else { return nil }
        self = b
    }

    public func contains(_ p: PhotoPlace) -> Bool {
        guard p.lat >= south, p.lat <= north else { return false }
        if east - west >= 360 { return true }
        let turned = (p.lng - west).truncatingRemainder(dividingBy: 360)
        return (turned < 0 ? turned + 360 : turned) + west <= east
    }
}

public enum MapPoints {
    static func real(_ p: PhotoPlace) -> Bool {
        p.lat.isFinite && p.lng.isFinite && abs(p.lat) <= 90 && abs(p.lng) <= 180 && !(p.lat == 0 && p.lng == 0)
    }

    /// The points in `cards` (already narrowed to those to show), newest first. A photo in two entries (a template's
    /// copy) is one point, with the newer entry. With `range`, an entry goes by its day written and a photo by its day
    /// taken.
    public static func of(_ cards: [Card], show: MapShown = .all, places: [String: KnownPhotoPlace] = [:], range: (String, String)? = nil, now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> [MapPoint] {
        var points: [MapPoint] = []
        var seen = Set<String>()
        func inRange(_ day: String) -> Bool { range.map { day >= $0.0 && day <= $0.1 } ?? true }
        for card in cards.sorted(by: { $0.createdAt != $1.createdAt ? $0.createdAt > $1.createdAt : $0.id < $1.id }) where card.type != .tag {
            if card.viewOnce { continue }
            if let exp = card.expiresAt, exp <= now { continue }
            if show != .photos, let loc = card.location {
                let place = PhotoPlace(lat: loc.lat, lng: loc.lng), day = Stream.entryDay(card)
                if real(place), inRange(day) {
                    points.append(MapPoint(id: card.id, kind: .entry, cardId: card.id, place: place, at: card.createdAt, day: day, thumb: nil, vaultId: card.vaultId, isVideo: false, isLive: card.isActiveLiveLocation(now: now)))
                }
            }
            guard show != .entries else { continue }
            for page in [card.content] + card.morePages {
                let media = Doc.media(page)
                guard !media.isEmpty else { continue }
                let facts = Doc.mediaFacts(page)
                for m in media {
                    // Kept apart from the entry since 2026-12-05 (`photo_places`); in the photo's block before.
                    guard let place = places[m.id]?.place ?? facts[m.id]?.place, real(place), seen.insert(m.id).inserted else { continue }
                    let (day, at) = PhotoInfo.shotAt(facts: facts[m.id], card: card)
                    guard inRange(day) else { continue }
                    let thumb: String?, isVideo: Bool
                    switch m {
                    case .photo(let id): thumb = Doc.displayPhotoId(id, facts: facts[id]); isVideo = false
                    case .video(let f): thumb = f.poster; isVideo = true
                    }
                    points.append(MapPoint(id: m.id, kind: .photo, cardId: card.id, place: place, at: at, day: day, thumb: thumb, vaultId: card.vaultId, isVideo: isVideo))
                }
            }
        }
        return points.enumerated().sorted { $0.element.at != $1.element.at ? $0.element.at > $1.element.at : $0.offset < $1.offset }.map(\.element)
    }
}
