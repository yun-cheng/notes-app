package dev.notesapp.core

import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * How photos and videos are sized in the stream, matching the web app's `photoLayout.ts`: each shown whole, at its
 * own shape, smaller rather than cropped. Only extreme shapes (taller than `TALLEST` or wider than `WIDEST`) clip.
 */
object PhotoLayout {
    const val MOST_WIDE = 420
    const val MOST_TALL = 440
    const val LEAST_WIDE = 200
    const val TALLEST = LEAST_WIDE.toDouble() / MOST_TALL.toDouble()
    const val WIDEST = 4.0

    private const val ROW_TALL = 200.0
    private const val ALBUM_TALL = 560.0
    private const val MOST_IN_ROW = 3

    data class AloneShape(val width: Int, val ratio: Double? = null)

    data class AlbumLayout(
        val rows: List<List<Int>>,
        val ratios: List<Double>,
        val width: Int,
    )

    fun shownRatio(ratio: Double): Double = max(TALLEST, min(WIDEST, ratio))

    fun aloneShape(ratio: Double?): AloneShape {
        if (ratio == null || !ratio.isFinite() || ratio <= 0.0) return AloneShape(MOST_WIDE, null)
        val shown = shownRatio(ratio)
        val w = max(LEAST_WIDE.toDouble(), min(MOST_WIDE.toDouble(), MOST_TALL * shown)).roundToInt()
        return AloneShape(w, shown)
    }

    fun albumLayout(ratios: List<Double?>): AlbumLayout {
        val shapes = ratios.map { r -> if (r != null && r.isFinite() && r > 0.0) shownRatio(r) else 1.0 }
        val n = shapes.size
        if (n == 0) return AlbumLayout(emptyList(), emptyList(), MOST_WIDE)

        var bestRows: List<List<Int>>? = null
        var bestCost = Double.POSITIVE_INFINITY

        fun split(from: Int, rows: List<List<Int>>) {
            if (from == n) {
                val heights = rows.map { row -> MOST_WIDE / row.sumOf { shapes[it] } }
                val total = heights.sum()
                var cost = heights.sumOf { h ->
                    val d = ln(h / ROW_TALL)
                    d * d
                }
                if (total > ALBUM_TALL) {
                    val over = (total - ALBUM_TALL) / 100.0
                    cost += over * over
                }
                if (n > 1) cost += rows.count { it.size == 1 } * 0.05
                if (cost < bestCost) {
                    bestCost = cost
                    bestRows = rows
                }
                return
            }
            for (size in 1..MOST_IN_ROW) {
                if (from + size > n) break
                val row = List(size) { k -> from + k }
                split(from + size, rows + listOf(row))
            }
        }

        split(0, emptyList())
        val chosen = bestRows!!
        val rowRatios = chosen.map { row -> row.sumOf { shapes[it] } }
        val tall = rowRatios.sumOf { r -> MOST_WIDE / r }
        val width = max((LEAST_WIDE + 40).toDouble(), min(MOST_WIDE.toDouble(), (MOST_WIDE * ALBUM_TALL) / tall)).roundToInt()
        return AlbumLayout(chosen, rowRatios, width)
    }
}
