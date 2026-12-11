package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import java.time.ZoneId
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The web app's own test cases for the Map: towns, points, what's in view and trips. */
class MapTest {
    private val towns = Gazetteer("London\tGB\t51.51\t-0.13\nKyoto\tJP\t35.02\t135.75\nBrixton\tGB\t51.46\t-0.11\nUji\tJP\t34.89\t135.80\nLisbon\tPT\t38.72\t-9.14\nŁódź\tPL\t51.77\t19.46\n")

    private fun at(day: String) = DateKey.parse(day)!!.atTime(12, 0).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
    private fun photo(id: String, place: PhotoPlace? = null, taken: String? = null) =
        jobj("type" to j("photo"), "attrs" to jobj("id" to j(id), "place" to place?.let { jobj("lat" to j(it.lat), "lng" to j(it.lng)) }, "taken" to taken?.let { j(it) }))
    private fun note(id: String, day: String, location: CardLocation?, vararg blocks: JsonElement) = Card(
        id, "v", at(day), false, 1,
        jobj("type" to j("note"), "title" to j(""), "createdAt" to j(at(day)), "location" to location?.json, "content" to jobj("type" to j("doc"), "content" to jarr(blocks.toList()))),
    )

    @Test fun namesAPlaceByItsTown() {
        assertEquals("Kyoto", towns.nearest(PhotoPlace(34.9671, 135.7727))?.name)
        assertEquals("Brixton", towns.nearest(PhotoPlace(51.4613, -0.1156))?.name)
        assertEquals("London", towns.nearest(PhotoPlace(51.49, -0.12))?.name)
        assertNull(towns.nearest(PhotoPlace(0.0, -30.0)))
        assertEquals("London", towns.city(PhotoPlace(51.4613, -0.1156))?.name)
        assertEquals(listOf("Kyoto"), towns.find("KY").map { it.name })
        assertEquals(listOf("Łódź"), towns.find("lodz").map { it.name })
        assertTrue(towns.find("l").isEmpty())
        assertEquals("Kyoto, Japan", towns.towns[1].label(Locale.ENGLISH))
        // Date Line wrap (±180°) and high-latitude (>1° longitude cell) lookup.
        val edgeTowns = Gazetteer("Taveuni\tFJ\t-16.80\t179.95\nLongyearbyen\tSJ\t78.22\t15.63\n")
        assertEquals("Taveuni", edgeTowns.nearest(PhotoPlace(-16.80, -179.95))?.name)
        assertEquals("Longyearbyen", edgeTowns.nearest(PhotoPlace(78.22, 17.40))?.name)
        assertNull(edgeTowns.nearest(PhotoPlace(89.9, 0.0)))
    }

    @Test fun takesEntriesAndPhotosWithAPlace() {
        val inari = PhotoPlace(34.9671, 135.7727)
        val kyoto = note("kyoto", "2026-11-27", CardLocation(34.97, 135.77), photo("torii", inari, "2026-11-26T07:12:00+09:00"), photo("nowhere"))
        val copy = note("copy", "2026-11-20", null, photo("torii", inari))
        val bad = note("bad", "2026-11-20", CardLocation(0.0, 0.0), photo("x", PhotoPlace(91.0, 10.0)))
        val points = MapPoints.of(listOf(copy, bad, kyoto))
        assertEquals(listOf("kyoto", "torii"), points.map { it.id })
        assertEquals(listOf("kyoto", "kyoto"), points.map { it.cardId })
        assertEquals(listOf("2026-11-27", "2026-11-26"), points.map { it.day })
        assertEquals(listOf("kyoto"), MapPoints.of(listOf(kyoto), MapShown.Entries).map { it.id })
        assertEquals(listOf("torii"), MapPoints.of(listOf(kyoto), MapShown.Photos).map { it.id })
        assertEquals(listOf("torii"), MapPoints.of(listOf(kyoto), range = "2026-11-26".."2026-11-26").map { it.id })
        // Where this account knows it was taken wins over its block.
        val moved = MapPoints.of(listOf(copy), places = mapOf("torii" to KnownPhotoPlace("v", true, PhotoPlace(38.71, -9.13))))
        assertEquals(listOf("Lisbon" to 1), towns.places(moved).map { it.first.name to it.second })
    }

    @Test fun tellsWhatsInView() {
        assertTrue(PhotoPlace(35.0, 135.0) in MapBounds(130.0, 30.0, 140.0, 40.0))
        assertFalse(PhotoPlace(45.0, 135.0) in MapBounds(130.0, 30.0, 140.0, 40.0))
        assertTrue(PhotoPlace(-17.0, -179.0) in MapBounds(170.0, -20.0, 190.0, -10.0))
        assertTrue(PhotoPlace(0.0, 10.0) in MapBounds(-400.0, -80.0, 400.0, 80.0))
        assertEquals(MapBounds(-1.0, 35.0, 135.0, 51.0), MapBounds.around(listOf(PhotoPlace(35.0, 135.0), PhotoPlace(51.0, -1.0))))
        assertNull(MapBounds.around(emptyList()))
    }

    @Test fun groupsWhatsNearEachOther() {
        val home = CardLocation(51.5, -0.12)
        val clusters = MapClusters(
            MapPoints.of(listOf(note("a", "2026-11-03", home), note("b", "2026-11-02", home), note("near", "2026-11-01", CardLocation(51.501, -0.12)), note("kyoto", "2026-10-01", CardLocation(35.0, 135.7)))),
        )
        assertEquals(listOf("a+3", "kyoto"), clusters.at(0.4).map { it.id })
        assertEquals(51.50033, clusters.at(0.0)[0].place.lat, 0.0001)
        val split = clusters.splitZoom(clusters.at(0.0)[0], 0.0)!!
        assertEquals(listOf("a+2", "near", "kyoto"), clusters.at(split).map { it.id })
        // Two written at the very same spot never come apart.
        assertEquals(listOf(2, 1, 1), clusters.at(20.0).map { it.count })
        assertNull(clusters.splitZoom(clusters.at(20.0)[0], 3.0))
    }

    @Test fun findsTripsAwayFromHome() {
        data class Shot(val id: String, val day: String, val place: PhotoPlace, val favorite: Boolean = false)
        val home = (1..6).map { Shot("home$it", "2026-0$it-10", PhotoPlace(51.51, -0.13)) }
        val away = listOf("k1" to "2026-04-02", "k2" to "2026-04-02", "k3" to "2026-04-03").map { (id, day) -> Shot(id, day, PhotoPlace(35.01, 135.77), id == "k2") }
        val trips = PhotoMemories.buildTrips(home + away, "2026-12-06", { it.day to at(it.day) }, { it.place }, { false }, { it.favorite }, { it.id }, towns)
        assertEquals(listOf("Trip to Kyoto"), trips.map { it.title })
        assertEquals("k2", trips[0].cover.id)
        assertEquals(3, trips[0].items.size)
        assertTrue(trips[0].isTrip)
    }
}
