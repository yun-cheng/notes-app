package dev.notesapp.core

import kotlin.math.exp
import kotlin.math.floor
import kotlin.math.max

/** A spot on the heat map, in pixels: entries at nearly one place, and what they count for. */
data class HeatSpot(val x: Double, val y: Double, val weight: Double)

/** The heat map's scale, as the web's `heat.ts`. */
object Heat {
    /** MapLibre's own: how much of a spot's weight is drawn at its center. */
    private const val AT_CENTER = 0.3989422804014327

    /**
     * The heat at the busiest spot of those in view, as MapLibre adds it up: each spot's weight, less the farther off, to
     * nothing at `radius`. The heat map is drawn as a share of it, so its red is always the most there is in view, be
     * that three entries or a thousand. Spots out of view add to one near the edge, but aren't the busiest themselves.
     */
    fun peak(spots: List<HeatSpot>, radius: Double, inView: (HeatSpot) -> Boolean): Double {
        // By squares as wide as the radius, so only a spot's neighbors are added up.
        fun square(v: Double) = floor(v / radius).toInt()
        fun cellKey(x: Int, y: Int) = (x.toLong() shl 32) or (y.toLong() and 0xFFFFFFFFL)
        val squares = HashMap<Long, MutableList<HeatSpot>>()
        for (s in spots) squares.getOrPut(cellKey(square(s.x), square(s.y))) { mutableListOf() }.add(s)
        val invR2 = 1.0 / (radius * radius)
        var peak = 0.0
        for (s in spots) {
            if (!inView(s)) continue
            val sx = square(s.x)
            val sy = square(s.y)
            var sum = 0.0
            for (i in -1..1) for (j in -1..1) {
                val cell = squares[cellKey(sx + i, sy + j)] ?: continue
                for (o in cell) {
                    val dx = o.x - s.x
                    val dy = o.y - s.y
                    val far = (dx * dx + dy * dy) * invR2
                    if (far < 1) sum += o.weight * exp(-4.5 * far)
                }
            }
            peak = max(peak, sum)
        }
        return peak * AT_CENTER
    }
}
