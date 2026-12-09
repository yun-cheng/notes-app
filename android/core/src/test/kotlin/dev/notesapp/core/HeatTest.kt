package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The web's `heat.test.ts`. */
class HeatTest {
    private val lone = Heat.peak(listOf(HeatSpot(0.0, 0.0, 1.0)), 20.0) { true }

    @Test fun isTheBusiestSpotsHoweverFarApartTheRestAre() {
        assertEquals(7 * lone, Heat.peak(listOf(HeatSpot(0.0, 0.0, 1.0), HeatSpot(500.0, 0.0, 7.0)), 20.0) { true }, 1e-9)
    }

    @Test fun addsUpSpotsCloseByLessTheFartherOff() {
        val near = Heat.peak(listOf(HeatSpot(19.0, 0.0, 1.0), HeatSpot(22.0, 0.0, 1.0)), 20.0) { true }
        val farther = Heat.peak(listOf(HeatSpot(19.0, 0.0, 1.0), HeatSpot(31.0, 0.0, 1.0)), 20.0) { true }
        assertTrue(near < 2 * lone)
        assertTrue(near > farther)
        assertTrue(farther > lone)
    }

    @Test fun leavesOutABusierSpotOutOfView() {
        val spots = listOf(HeatSpot(0.0, 0.0, 1.0), HeatSpot(0.0, 500.0, 90.0))
        assertEquals(lone, Heat.peak(spots, 20.0) { it.y < 400 }, 1e-9)
        assertEquals(0.0, Heat.peak(spots, 20.0) { false })
    }

    /** As the web's clustered heat source: 8 points apart up to zoom 16, then each point alone. */
    @Test fun groupsPointsForTheHeatMapCloserThanThePins() {
        // About 4 and 40 points apart at zoom 10 (a world 524,288 points across).
        fun at(id: String, lng: Double) = MapPoint(id, false, id, PhotoPlace(0.0, lng), 0, "2026-12-09", null, "v", false)
        val near = listOf(at("a", 0.0), at("b", 360.0 * 4 / 524_288))
        val far = listOf(at("a", 0.0), at("b", 360.0 * 40 / 524_288))
        assertEquals(1, MapClusters.heat(near).at(10.0).size)
        assertEquals(2, MapClusters.heat(far).at(10.0).size)
        assertEquals(1, MapClusters(far).at(10.0).size)
        assertEquals(2, MapClusters.heat(near).at(17.0).size)
    }
}
