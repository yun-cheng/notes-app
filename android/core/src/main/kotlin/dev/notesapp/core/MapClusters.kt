package dev.notesapp.core

import kotlin.math.PI
import kotlin.math.atan
import kotlin.math.exp
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.sin

/** What the Map draws at one spot: one entry or photo, or several too near each other to tell apart, newest first. */
data class MapCluster(
    /** Its newest point's ID and how many it holds: the same cluster keeps its pin as the map zooms. */
    val id: String,
    val place: PhotoPlace,
    val points: List<MapPoint>,
) {
    val count: Int get() = points.size
    /** The newest photo in it, for its face. */
    val face: MapPoint? get() = points.firstOrNull { it.thumb != null }
    val hasPhotos: Boolean get() = points.any { it.isPhoto }
}

/**
 * The Map's points grouped at each zoom as the web's are (MapLibre's clusters: 56 points apart, up to zoom 17). Past
 * that only points at the very same spot stay together, however far it's zoomed in: home, written at a thousand times.
 * The heat map's are grouped 8 points apart, up to 16 (`heat`).
 */
class MapClusters(val points: List<MapPoint>, private val radius: Double = RADIUS, private val maxZoom: Int = MAX_ZOOM) {
    /** Each point on the web's map, 0 to 1 from its west and north edges. */
    private val xs = DoubleArray(points.size) { points[it].place.lng / 360 + 0.5 }
    private val ys = DoubleArray(points.size) {
        val s = sin(points[it].place.lat * PI / 180).coerceIn(-0.9999, 0.9999)
        0.5 - 0.25 * ln((1 + s) / (1 - s)) / PI
    }
    private val byZoom = HashMap<Int, List<MapCluster>>()

    fun at(zoom: Double): List<MapCluster> {
        val z = floor(zoom).toInt().coerceIn(0, maxZoom + 1)
        return synchronized(byZoom) { byZoom.getOrPut(z) { group(points.indices.toList(), z).map(::cluster) } }
    }

    /** How far to zoom in for a cluster to come apart; null when it's all at one spot. */
    fun splitZoom(cluster: MapCluster, from: Double): Double? {
        val ids = cluster.points.mapTo(HashSet()) { it.id }
        val members = points.indices.filter { points[it].id in ids }
        return ((floor(from).toInt() + 1).coerceIn(0, maxZoom + 1)..maxZoom + 1).firstOrNull { group(members, it).size > 1 }?.toDouble()
    }

    private fun cluster(members: List<Int>): MapCluster {
        val first = points[members[0]]
        if (members.size == 1) return MapCluster(first.id, first.place, listOf(first))
        val x = members.sumOf { xs[it] } / members.size
        val y = members.sumOf { ys[it] } / members.size
        val place = PhotoPlace(360 / PI * atan(exp((180 - y * 360) * PI / 180)) - 90, (x - 0.5) * 360)
        return MapCluster("${first.id}+${members.size}", place, members.map { points[it] })
    }

    /** Each point not yet taken gathers those around it, newest first. */
    private fun group(members: List<Int>, zoom: Int): List<List<Int>> {
        if (zoom > maxZoom) return members.groupBy { points[it].place }.values.toList()
        val r = radius / (512.0 * (1L shl zoom))
        fun square(x: Long, y: Long) = x * 100_000_000L + y
        fun sx(i: Int) = floor(xs[i] / r).toLong()
        fun sy(i: Int) = floor(ys[i] / r).toLong()
        val squares = members.groupBy { square(sx(it), sy(it)) }
        val taken = HashSet<Int>()
        return members.mapNotNull { i ->
            if (!taken.add(i)) return@mapNotNull null
            val mine = mutableListOf(i)
            for (dx in -1L..1L) for (dy in -1L..1L) for (j in squares[square(sx(i) + dx, sy(i) + dy)].orEmpty()) {
                if (j in taken) continue
                val x = xs[j] - xs[i]
                val y = ys[j] - ys[i]
                if (x * x + y * y <= r * r) { taken.add(j); mine.add(j) }
            }
            mine.sorted()
        }
    }

    companion object {
        private const val RADIUS = 56.0
        private const val MAX_ZOOM = 17

        /** The heat map's groups, as the web's clustered heat source has them. */
        fun heat(points: List<MapPoint>) = MapClusters(points, radius = 8.0, maxZoom = 16)
    }
}
