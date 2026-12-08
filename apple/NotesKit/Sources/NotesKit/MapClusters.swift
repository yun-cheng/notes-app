import Foundation

/// What the Map draws at one spot: one entry or photo, or several too near each other to tell apart.
public struct MapCluster: Sendable, Hashable, Identifiable {
    /// Its newest point's ID and how many it holds: the same cluster keeps its pin as the map zooms.
    public let id: String
    public let place: PhotoPlace
    /// Newest first.
    public let points: [MapPoint]

    public var count: Int { points.count }
    /// The newest photo in it, for its face.
    public var face: MapPoint? { points.first { $0.thumb != nil } }
    public var hasPhotos: Bool { points.contains { $0.kind == .photo } }
}

/// The Map's points grouped at each zoom as the web's are (MapLibre's clusters: 56 points apart, up to zoom 17). Past
/// that only points at the very same spot stay together, however far it's zoomed in: home, written at a thousand times.
public final class MapClusters {
    public let points: [MapPoint]
    /// Each point on the web's map, 0 to 1 from its west and north edges.
    private let at: [(x: Double, y: Double)]
    private var byZoom: [Int: [MapCluster]] = [:]

    private static let radius = 56.0
    private static let maxZoom = 17

    public init(_ points: [MapPoint]) {
        self.points = points
        at = points.map { Self.flat($0.place) }
    }

    public static func flat(_ p: PhotoPlace) -> (x: Double, y: Double) {
        let s = min(max(sin(p.lat * .pi / 180), -0.9999), 0.9999)
        return (p.lng / 360 + 0.5, 0.5 - 0.25 * log((1 + s) / (1 - s)) / .pi)
    }

    private static func place(_ x: Double, _ y: Double) -> PhotoPlace {
        PhotoPlace(lat: 360 / .pi * atan(exp((180 - y * 360) * .pi / 180)) - 90, lng: (x - 0.5) * 360)
    }

    public func at(zoom: Double) -> [MapCluster] {
        let z = min(max(Int(zoom.rounded(.down)), 0), Self.maxZoom + 1)
        if let was = byZoom[z] { return was }
        let made = group(Array(points.indices), z).map(cluster)
        byZoom[z] = made
        return made
    }

    /// How far to zoom in for a cluster to come apart; nil when it's all at one spot.
    public func splitZoom(_ cluster: MapCluster, from zoom: Double) -> Double? {
        let ids = Set(cluster.points.map(\.id))
        let members = points.indices.filter { ids.contains(points[$0].id) }
        for z in min(max(Int(zoom.rounded(.down)) + 1, 0), Self.maxZoom + 1)...(Self.maxZoom + 1) where group(members, z).count > 1 { return Double(z) }
        return nil
    }

    private func cluster(_ members: [Int]) -> MapCluster {
        let first = points[members[0]]
        guard members.count > 1 else { return MapCluster(id: first.id, place: first.place, points: [first]) }
        let n = Double(members.count)
        let x = members.reduce(0) { $0 + at[$1].x } / n, y = members.reduce(0) { $0 + at[$1].y } / n
        return MapCluster(id: "\(first.id)+\(members.count)", place: Self.place(x, y), points: members.map { points[$0] })
    }

    private struct Square: Hashable { let x: Int, y: Int }

    /// Each point not yet taken gathers those around it, newest first.
    private func group(_ members: [Int], _ zoom: Int) -> [[Int]] {
        if zoom > Self.maxZoom {
            var order: [PhotoPlace] = []
            let same = Dictionary(grouping: members) { points[$0].place }
            var seen = Set<PhotoPlace>()
            for i in members where seen.insert(points[i].place).inserted { order.append(points[i].place) }
            return order.compactMap { same[$0] }
        }
        let r = Self.radius / (512 * pow(2, Double(zoom)))
        func square(_ i: Int) -> Square { Square(x: Int((at[i].x / r).rounded(.down)), y: Int((at[i].y / r).rounded(.down))) }
        let squares = Dictionary(grouping: members, by: square)
        var taken = Set<Int>()
        var out: [[Int]] = []
        for i in members where taken.insert(i).inserted {
            let s = square(i)
            var mine = [i]
            for dx in -1...1 {
                for dy in -1...1 {
                    for j in squares[Square(x: s.x + dx, y: s.y + dy)] ?? [] where !taken.contains(j) {
                        let x = at[j].x - at[i].x, y = at[j].y - at[i].y
                        if x * x + y * y <= r * r { taken.insert(j); mine.append(j) }
                    }
                }
            }
            out.append(mine.sorted())
        }
        return out
    }
}
