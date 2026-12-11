package dev.notesapp.core

import java.text.Normalizer
import java.util.Locale
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/** A town from the world's list, as the web's `placeNames.ts`. `rank` is its place by size, 0 the largest. */
data class Town(val name: String, val country: String, val lat: Double, val lng: Double, val rank: Int) {
    val place: PhotoPlace get() = PhotoPlace(lat, lng)

    /** "Kyoto, Japan", the country in the reader's language. */
    fun label(locale: Locale = Locale.getDefault()): String =
        "$name, ${Locale.Builder().setRegion(country).build().getDisplayCountry(locale).ifEmpty { country }}"
}

/**
 * Places named on the device, from the world's towns and cities of 5,000 people or more (GeoNames, the web's
 * `public/places/cities.tsv`, in the app itself), so naming where something was written asks no one and works offline.
 * `text` is the list as the file has it: a town a line, name, country, latitude and longitude, largest first.
 */
class Gazetteer(text: String) {
    val towns: List<Town>
    /** Each town's name as it's typed without its marks, to find it by. */
    private val folded: List<String>
    /** The towns in each one-degree square, by `cell`. */
    private val cells = HashMap<Int, MutableList<Town>>()

    init {
        val list = ArrayList<Town>()
        for (line in text.lineSequence()) {
            val parts = line.split('\t')
            if (parts.size < 4 || parts[0].isEmpty()) continue
            val town = Town(parts[0], parts[1], parts[2].toDoubleOrNull() ?: continue, parts[3].trim().toDoubleOrNull() ?: continue, list.size)
            list.add(town)
            cells.getOrPut(cell(town.lat, town.lng)) { mutableListOf() }.add(town)
        }
        towns = list
        folded = list.map { fold(it.name) }
    }

    private fun around(at: PhotoPlace, within: Double): List<Town> {
        val latSpan = kotlin.math.ceil(within / 111.0).toInt().coerceAtLeast(1)
        val cosLat = maxOf(0.05, cos(at.lat * kotlin.math.PI / 180.0))
        val lngSpan = kotlin.math.ceil(within / (111.0 * cosLat)).toInt().coerceIn(1, 180)
        val baseLat = floor(at.lat).toInt()
        val baseLng = floor(at.lng).toInt()
        val seen = HashSet<Int>()
        val out = mutableListOf<Town>()
        for (dLat in -latSpan..latSpan) {
            val latIdx = baseLat + dLat
            if (latIdx !in -90..90) continue
            for (dLng in -lngSpan..lngSpan) {
                val lngIdx = ((baseLng + dLng + 180).mod(360)) - 180
                val key = cellKey(latIdx, lngIdx)
                if (seen.add(key)) cells[key]?.let(out::addAll)
            }
        }
        return out
    }

    /**
     * The town a place is in or near: the nearest within 50 km, a larger one winning over a smaller one a little nearer.
     * Null out at sea or in the wilds.
     */
    fun nearest(at: PhotoPlace, within: Double = 50.0): Town? {
        var best: Town? = null
        var bestScore = Double.POSITIVE_INFINITY
        for (town in around(at, within)) {
            val km = km(at, town.place)
            if (km > within) continue
            val score = km * (1 + log10(2.0 + town.rank) / 8)
            if (score < bestScore) { best = town; bestScore = score }
        }
        return best
    }

    /**
     * The city a place is in or around, for grouping: the largest town within 25 km, so London's neighbourhoods are
     * London, else the nearest town further out.
     */
    fun city(at: PhotoPlace, within: Double = 25.0): Town? =
        around(at, within).filter { km(at, it.place) <= within }.minByOrNull { it.rank } ?: nearest(at)

    /** Towns whose name starts with the words typed (any case, any accents), largest first. */
    fun find(words: String, limit: Int = 6): List<Town> {
        val want = fold(words.trim())
        if (want.length < 2) return emptyList()
        return folded.asSequence().withIndex().filter { it.value.startsWith(want) }.take(limit).map { towns[it.index] }.toList()
    }

    /** The cities most written in, for the Map's Place chip: how many points each has, most first. */
    fun places(points: List<MapPoint>): List<Pair<Town, Int>> {
        val counts = HashMap<Town, Int>()
        // Many are written at one spot (home, the office), named once.
        for ((place, n) in points.groupingBy { it.place }.eachCount()) city(place)?.let { counts[it] = (counts[it] ?: 0) + n }
        return counts.toList().sortedWith(compareBy({ -it.second }, { it.first.rank }))
    }

    companion object {
        private fun cellKey(latIdx: Int, lngIdx: Int) = (latIdx + 90) * 400 + lngIdx + 180
        private fun cell(lat: Double, lng: Double) = cellKey(floor(lat).toInt(), ((floor(lng).toInt() + 180).mod(360)) - 180)

        /** Kilometres between two places, near enough. */
        fun km(a: PhotoPlace, b: PhotoPlace): Double {
            val rad = kotlin.math.PI / 180
            val sLat = sin((b.lat - a.lat) * rad / 2)
            val sLng = sin((b.lng - a.lng) * rad / 2)
            return 12742 * asin(min(1.0, sqrt(sLat * sLat + cos(a.lat * rad) * cos(b.lat * rad) * sLng * sLng)))
        }

        private val MARKS = Regex("\\p{M}+")
        private val LETTERS = mapOf('ł' to "l", 'ø' to "o", 'đ' to "d", 'ð' to "d", 'þ' to "th", 'ß' to "ss", 'æ' to "ae", 'œ' to "oe", 'ı' to "i")

        /** Letters as they're typed without their marks: "Łódź" as "lodz". */
        internal fun fold(s: String): String {
            if (s.all { it.code < 128 }) return s.lowercase(Locale.ROOT)
            val plain = Normalizer.normalize(s, Normalizer.Form.NFD).replace(MARKS, "").lowercase(Locale.ROOT)
            return buildString { for (c in plain) append(LETTERS[c] ?: c) }
        }
    }
}
