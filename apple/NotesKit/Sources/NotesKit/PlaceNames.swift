import Foundation

/// A town from the world's list, as the web's `placeNames.ts`.
public struct Town: Sendable, Hashable {
    public let name: String
    /// Its country's two-letter code.
    public let country: String
    public let lat: Double
    public let lng: Double
    /// Its place by size, 0 the largest.
    public let rank: Int

    /// "Kyoto, Japan", the country in the reader's language.
    public func label(_ locale: Locale = .current) -> String {
        "\(name), \(locale.localizedString(forRegionCode: country) ?? country)"
    }
}

/// Places named on the device, from the world's towns and cities of 5,000 people or more (GeoNames, the web's
/// `public/places/cities.tsv`, in the app itself), so naming where something was written asks no one and works offline.
public struct Gazetteer: Sendable {
    public let towns: [Town]
    /// Each town's name as it's typed without its marks, to find it by.
    private let folded: [String]
    /// The towns in each one-degree square, by `cell`.
    private let cells: [Int: [Town]]

    /// The list as the file has it: a town a line, name, country, latitude and longitude, largest first.
    public init(_ text: String) {
        var towns: [Town] = []
        var cells: [Int: [Town]] = [:]
        for line in text.split(separator: "\n") {
            let parts = line.split(separator: "\t", omittingEmptySubsequences: false)
            guard parts.count >= 4, !parts[0].isEmpty,
                  let lat = Double(parts[2]), let lng = Double(parts[3]),
                  lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180 else { continue }
            let town = Town(name: String(parts[0]), country: String(parts[1]), lat: lat, lng: lng, rank: towns.count)
            towns.append(town)
            cells[Self.cell(lat, lng), default: []].append(town)
        }
        self.towns = towns
        self.cells = cells
        folded = towns.map { Self.fold($0.name) }
    }

    private static func cell(_ lat: Double, _ lng: Double) -> Int { (Int(lat.rounded(.down)) + 90) * 400 + Int(lng.rounded(.down)) + 180 }

    private func around(_ at: PhotoPlace) -> [Town] {
        guard at.lat.isFinite, at.lng.isFinite, abs(at.lat) <= 90, abs(at.lng) <= 180 else { return [] }
        return (-1...1).flatMap { dLat in (-1...1).flatMap { dLng in cells[Self.cell(at.lat + Double(dLat), at.lng + Double(dLng))] ?? [] } }
    }

    /// Kilometres between two places, near enough.
    public static func km(_ a: PhotoPlace, _ b: PhotoPlace) -> Double {
        let rad = Double.pi / 180
        let dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad
        let h = pow(sin(dLat / 2), 2) + cos(a.lat * rad) * cos(b.lat * rad) * pow(sin(dLng / 2), 2)
        return 12742 * asin(min(1, h.squareRoot()))
    }

    /// The town a place is in or near: the nearest within 50 km, a larger one winning over a smaller one a little nearer.
    /// Nil out at sea or in the wilds.
    public func nearest(_ at: PhotoPlace, within: Double = 50) -> Town? {
        var best: Town?
        var bestScore = Double.infinity
        for town in around(at) {
            let km = Self.km(at, PhotoPlace(lat: town.lat, lng: town.lng))
            guard km <= within else { continue }
            let score = km * (1 + log10(2 + Double(town.rank)) / 8)
            if score < bestScore { best = town; bestScore = score }
        }
        return best
    }

    /// The city a place is in or around, for grouping: the largest town within 25 km, so London's neighbourhoods are
    /// London, else the nearest town further out.
    public func city(_ at: PhotoPlace, within: Double = 25) -> Town? {
        var best: Town?
        for town in around(at) where town.rank < best?.rank ?? .max && Self.km(at, PhotoPlace(lat: town.lat, lng: town.lng)) <= within { best = town }
        return best ?? nearest(at)
    }

    /// Towns whose name starts with the words typed (any case, any accents), largest first.
    public func find(_ words: String, limit: Int = 6) -> [Town] {
        let want = Self.fold(words.trimmingCharacters(in: .whitespacesAndNewlines))
        guard want.count >= 2 else { return [] }
        var found: [Town] = []
        for (i, name) in folded.enumerated() where name.hasPrefix(want) {
            found.append(towns[i])
            if found.count >= limit { break }
        }
        return found
    }

    private static let letters: [Character: String] = ["ł": "l", "ø": "o", "đ": "d", "ð": "d", "þ": "th", "ß": "ss", "æ": "ae", "œ": "oe", "ı": "i"]

    /// Letters as they're typed without their marks: "Łódź" as "lodz".
    static func fold(_ s: String) -> String {
        let plain = s.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: nil).lowercased()
        return plain.allSatisfy(\.isASCII) ? plain : plain.reduce(into: "") { $0 += letters[$1] ?? String($1) }
    }

    /// The cities most written in, for the Map's Place chip: how many points each has, most first.
    public func places(of points: [MapPoint]) -> [(town: Town, count: Int)] {
        var counts: [Town: Int] = [:]
        // Many are written at one spot (home, the office), named once.
        var known: [PhotoPlace: Town?] = [:]
        for p in points {
            let town: Town?
            if let was = known[p.place] { town = was } else { town = city(p.place); known[p.place] = .some(town) }
            if let town { counts[town, default: 0] += 1 }
        }
        return counts.map { (town: $0.key, count: $0.value) }.sorted { $0.count != $1.count ? $0.count > $1.count : $0.town.rank < $1.town.rank }
    }
}
