import Foundation

/// A spot on the heat map, in the map's own units on screen: entries at nearly one place, and what they count for.
public struct HeatSpot: Sendable, Hashable {
    public var x: Double
    public var y: Double
    public var weight: Double

    public init(x: Double, y: Double, weight: Double) { self.x = x; self.y = y; self.weight = weight }
}

/// The heat map's scale, as the web's `heat.ts`.
public enum Heat {
    /// MapLibre's own: how much of a spot's weight is drawn at its center.
    public static let atCenter = 0.3989422804014327

    /// The heat at the busiest spot of those in view, as MapLibre adds it up: each spot's weight, less the farther off,
    /// to nothing at `radius`. The heat map is drawn as a share of it, so its red is always the most there is in view,
    /// be that three entries or a thousand. Spots out of view add to one near the edge, but aren't the busiest
    /// themselves.
    public static func peak(_ spots: [HeatSpot], radius: Double, inView: (HeatSpot) -> Bool) -> Double {
        // By squares as wide as the radius, so only a spot's neighbors are added up.
        struct Square: Hashable { let x: Int; let y: Int }
        func square(_ s: HeatSpot) -> Square { Square(x: Int((s.x / radius).rounded(.down)), y: Int((s.y / radius).rounded(.down))) }
        var squares: [Square: [HeatSpot]] = [:]
        for s in spots { squares[square(s), default: []].append(s) }
        var peak = 0.0
        for s in spots where inView(s) {
            let at = square(s)
            var sum = 0.0
            for i in -1...1 {
                for j in -1...1 {
                    for o in squares[Square(x: at.x + i, y: at.y + j)] ?? [] {
                        let far = ((o.x - s.x) * (o.x - s.x) + (o.y - s.y) * (o.y - s.y)) / (radius * radius)
                        if far < 1 { sum += o.weight * exp(-4.5 * far) }
                    }
                }
            }
            peak = max(peak, sum)
        }
        return peak * atCenter
    }
}
