import Foundation

/// How photos and videos are sized in the journal stream, matching the web's `photoLayout.ts`:
/// each shown whole at its own shape (up to 420×440, min 200 wide), and albums arranged in balanced rows.
public enum StreamPhotoLayout {
    public static let mostWide: Double = 420
    public static let mostTall: Double = 440
    public static let leastWide: Double = 200
    public static let tallest: Double = leastWide / mostTall
    public static let widest: Double = 4.0

    private static let rowTall: Double = 200
    private static let albumTall: Double = 560
    private static let mostInRow: Int = 3

    public struct AloneShape: Sendable, Equatable {
        public var width: Double
        public var ratio: Double?
        public init(width: Double, ratio: Double?) {
            self.width = width
            self.ratio = ratio
        }
    }

    public struct AlbumLayout: Sendable, Equatable {
        /// Item indices per row, in order.
        public var rows: [[Int]]
        /// Sum of shown ratios for each row.
        public var ratios: [Double]
        /// Overall album width (at most `mostWide`; narrower if it would exceed `albumTall`).
        public var width: Double
        public init(rows: [[Int]], ratios: [Double], width: Double) {
            self.rows = rows
            self.ratios = ratios
            self.width = width
        }
    }

    /// Clamps an aspect ratio into the displayable `[tallest, widest]` range.
    public static func shownRatio(_ ratio: Double) -> Double {
        max(tallest, min(widest, ratio))
    }

    /// Computes width and clamped aspect ratio for a single photo/video bubble.
    public static func aloneShape(_ ratio: Double?) -> AloneShape {
        guard let ratio, ratio.isFinite, ratio > 0 else { return AloneShape(width: mostWide, ratio: nil) }
        let shown = shownRatio(ratio)
        let width = max(leastWide, min(mostWide, mostTall * shown)).rounded()
        return AloneShape(width: width, ratio: shown)
    }

    /// Splits an album's items into balanced aspect-ratio rows of 1–3 items, matching `albumLayout` on the web.
    public static func albumLayout(_ ratios: [Double?]) -> AlbumLayout {
        let shapes = ratios.map { r -> Double in
            guard let r, r.isFinite, r > 0 else { return 1.0 }
            return shownRatio(r)
        }
        let n = shapes.count
        guard n > 0 else { return AlbumLayout(rows: [], ratios: [], width: mostWide) }

        var bestRows: [[Int]] = []
        var bestCost = Double.infinity

        func split(from: Int, rows: [[Int]]) {
            if from == n {
                var heights: [Double] = []
                heights.reserveCapacity(rows.count)
                var total = 0.0
                var cost = 0.0
                for row in rows {
                    let sumR = row.reduce(0.0) { $0 + shapes[$1] }
                    let h = mostWide / sumR
                    heights.append(h)
                    total += h
                    let d = log(h / rowTall)
                    cost += d * d
                }
                if total > albumTall {
                    let over = (total - albumTall) / 100.0
                    cost += over * over
                }
                if n > 1 {
                    let singles = rows.filter { $0.count == 1 }.count
                    cost += Double(singles) * 0.05
                }
                if cost < bestCost {
                    bestCost = cost
                    bestRows = rows
                }
                return
            }
            let maxSize = min(mostInRow, n - from)
            for size in 1...maxSize {
                let row = Array(from..<(from + size))
                split(from: from + size, rows: rows + [row])
            }
        }

        split(from: 0, rows: [])
        let rowRatios = bestRows.map { row in row.reduce(0.0) { $0 + shapes[$1] } }
        let tall = rowRatios.reduce(0.0) { $0 + mostWide / $1 }
        let width = max(leastWide + 40, min(mostWide, (mostWide * albumTall) / tall)).rounded()
        return AlbumLayout(rows: bestRows, ratios: rowRatios, width: width)
    }
}
