package dev.notesapp.core

import kotlin.math.abs

/**
 * What the Map shows, as the web's `mapPoints.ts`: each entry written somewhere, and each photo or video that says
 * where it was taken, as a point. A photo in an entry written there too is a point of its own.
 */
data class MapPoint(
    /** The entry's ID for an entry, the photo's for a photo. */
    val id: String,
    val isPhoto: Boolean,
    val cardId: String,
    val place: PhotoPlace,
    /** When: the entry written, or the photo taken. */
    val at: Long,
    val day: String,
    /** What to show for it: a photo itself, or a video's still. */
    val thumb: String?,
    val vaultId: String,
    val isVideo: Boolean,
    val isLive: Boolean = false,
)

/** Which points the Map shows: both, or entries alone, or photos alone (its Show chip). */
enum class MapShown { All, Entries, Photos }

/** The edges of a map in view; `west` past `east` is written as `east` beyond 180, where it crosses the date line. */
data class MapBounds(val west: Double, val south: Double, val east: Double, val north: Double) {
    operator fun contains(p: PhotoPlace): Boolean {
        if (p.lat < south || p.lat > north) return false
        if (east - west >= 360) return true
        return (p.lng - west).mod(360.0) + west <= east
    }

    companion object {
        /** The edges around every place; null for none. */
        fun around(places: List<PhotoPlace>): MapBounds? =
            if (places.isEmpty()) null else MapBounds(places.minOf { it.lng }, places.minOf { it.lat }, places.maxOf { it.lng }, places.maxOf { it.lat })
    }
}

object MapPoints {
    private fun real(p: PhotoPlace) = p.lat.isFinite() && p.lng.isFinite() && abs(p.lat) <= 90 && abs(p.lng) <= 180 && !(p.lat == 0.0 && p.lng == 0.0)

    /**
     * The points in `cards` (already narrowed to those to show), newest first. A photo in two entries (a template's
     * copy) is one point, with the newer entry. With `range`, an entry goes by its day written and a photo by its day
     * taken.
     */
    fun of(cards: List<Card>, show: MapShown = MapShown.All, places: Map<String, KnownPhotoPlace> = emptyMap(), range: ClosedRange<String>? = null, now: Long = System.currentTimeMillis(), vaultChats: Map<String, VaultChatSettings?> = emptyMap()): List<MapPoint> {
        val points = ArrayList<MapPoint>()
        val seen = HashSet<String>()
        for (card in cards.sortedWith(compareByDescending<Card> { it.createdAt }.thenBy { it.id })) {
            if (card.type == CardType.tag || card.viewOnce || card.isExpired(vaultChats[card.vaultId], now)) continue
            if (show != MapShown.Photos) card.location?.let { loc ->
                val place = PhotoPlace(loc.lat, loc.lng)
                val day = Stream.entryDay(card)
                if (real(place) && (range == null || day in range)) {
                    points.add(MapPoint(card.id, isPhoto = false, card.id, place, card.createdAt, day, thumb = null, card.vaultId, isVideo = false, isLive = card.isActiveLiveLocation(now)))
                }
            }
            if (show == MapShown.Entries) continue
            for (page in listOf(card.content) + card.morePages) {
                val media = Doc.media(page)
                if (media.isEmpty()) continue
                val facts = PhotoMeta.mediaFacts(page)
                for (m in media) {
                    // Kept apart from the entry since 2026-12-05 (`photo_places`); in the photo's block before.
                    val place = places[m.id]?.place ?: facts[m.id]?.place ?: continue
                    if (!real(place) || !seen.add(m.id)) continue
                    val (day, at) = PhotoInfo.shotAt(facts[m.id], card)
                    if (range != null && day !in range) continue
                    val thumb = when (m) {
                        is Doc.Media.Photo -> PhotoMeta.displayPhotoId(m.id, facts[m.id])
                        is Doc.Media.Video -> m.file.poster
                    }
                    points.add(MapPoint(m.id, isPhoto = true, card.id, place, at, day, thumb, card.vaultId, isVideo = m is Doc.Media.Video))
                }
            }
        }
        return points.sortedByDescending { it.at }
    }
}
