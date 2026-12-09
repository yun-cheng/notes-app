import Testing
@testable import NotesKit

/// The web's `heat.test.ts`.
struct HeatTests {
    let lone = Heat.peak([HeatSpot(x: 0, y: 0, weight: 1)], radius: 20) { _ in true }

    @Test func isTheBusiestSpotsHoweverFarApartTheRestAre() {
        let p = Heat.peak([HeatSpot(x: 0, y: 0, weight: 1), HeatSpot(x: 500, y: 0, weight: 7)], radius: 20) { _ in true }
        #expect(abs(p - 7 * lone) < 1e-9)
    }

    @Test func addsUpSpotsCloseByLessTheFartherOff() {
        let near = Heat.peak([HeatSpot(x: 19, y: 0, weight: 1), HeatSpot(x: 22, y: 0, weight: 1)], radius: 20) { _ in true }
        let farther = Heat.peak([HeatSpot(x: 19, y: 0, weight: 1), HeatSpot(x: 31, y: 0, weight: 1)], radius: 20) { _ in true }
        #expect(near < 2 * lone)
        #expect(near > farther)
        #expect(farther > lone)
    }

    @Test func leavesOutABusierSpotOutOfView() {
        let spots = [HeatSpot(x: 0, y: 0, weight: 1), HeatSpot(x: 0, y: 500, weight: 90)]
        #expect(abs(Heat.peak(spots, radius: 20) { $0.y < 400 } - lone) < 1e-9)
        #expect(Heat.peak(spots, radius: 20) { _ in false } == 0)
    }
}
