import Testing
@testable import NotesKit

/// The web's `photoStacks.test.ts`, run against the Swift port.
struct PhotoStacksTests {
    struct Shot { let id: String; let facts: PhotoFacts; var video = false }

    func shot(_ id: String, _ taken: String?, favorite: Bool = false, video: Bool = false) -> Shot {
        Shot(id: id, facts: PhotoFacts(taken: taken, favorite: favorite), video: video)
    }

    func sig(_ h: UInt64, _ v: UInt64, _ rgb: [UInt8]) -> PhotoSignature {
        PhotoSignature(h: h, v: v, c: (0..<48).map { rgb[$0 % 3] })
    }

    func group(_ items: [Shot], _ sigs: [String: PhotoSignature?]? = nil, enabled: Bool = true, unstacked: Set<String> = [], topPicks: [String: String] = [:]) -> [PhotoStackSlot<Shot>] {
        PhotoStacks.groupDay(
            items: items, enabled: enabled, idOf: \.id, factsOf: \.facts, isVideo: \.video, unstacked: unstacked, topPicks: topPicks,
            visuallySimilar: { a, b in sigs.map { PhotoStacks.looksAlike(a.id, b.id, signatures: $0) } ?? false }
        )
    }

    @Test func signaturesIgnoreExposureButTellScenesApart() {
        var bright = [UInt8](repeating: 0, count: 324), dark = bright, orange = bright
        for y in 0..<9 {
            for x in 0..<9 {
                let p = (y * 9 + x) * 4
                let sky = y < 4
                bright[p] = sky ? 140 : 40; bright[p + 1] = sky ? 190 : 100; bright[p + 2] = sky ? 240 : 170; bright[p + 3] = 255
                for k in 0..<3 { dark[p + k] = UInt8((Double(bright[p + k]) * 0.6).rounded()) }
                dark[p + 3] = 255
                orange[p] = x < 4 ? 220 : 120; orange[p + 1] = x < 4 ? 110 : 60; orange[p + 2] = 40; orange[p + 3] = 255
            }
        }
        let sBright = PhotoSignature(rgba9x9: bright), sDark = PhotoSignature(rgba9x9: dark), sOrange = PhotoSignature(rgba9x9: orange)
        #expect(sBright.distance(to: sDark).grad == 0)
        #expect(sBright.isSimilar(to: sDark))
        #expect(!sBright.isSimilar(to: sOrange))
        #expect(PhotoSignature(encoded: sOrange.encoded) == sOrange)
    }

    @Test func averagesEachCellOfABiggerPicture() {
        // 18×18, each 2×2 block one gray: the same as those grays at 9×9.
        var big = [UInt8](repeating: 255, count: 18 * 18 * 4), nine = [UInt8](repeating: 255, count: 324)
        for i in 0..<(18 * 18) {
            let g = UInt8((i / 18 / 2 * 9 + i % 18 / 2) * 3)
            for k in 0..<3 { big[i * 4 + k] = g }
        }
        for i in 0..<81 { for k in 0..<3 { nine[i * 4 + k] = UInt8(i * 3) } }
        #expect(PhotoSignature(width: 18, height: 18, rgba: big) == PhotoSignature(rgba9x9: nine))
    }

    @Test func chainsAlikeShotsAndPicksTheFavorite() {
        let days = [shot("p3", "2026-12-01T10:00:26Z"), shot("p2", "2026-12-01T10:00:12Z", favorite: true), shot("p1", "2026-12-01T10:00:00Z"), shot("p0", "2026-12-01T09:58:00Z")]
        #expect(PhotoStacks.burstCandidates(days, factsOf: \.facts, isVideo: \.video).map(\.id) == ["p3", "p2", "p1"])
        let sigs: [String: PhotoSignature?] = [
            "p1": sig(0b1111, 0b1010, [80, 120, 180]),
            "p2": sig(0b1110, 0b1010, [82, 118, 178]),
            "p3": sig(0b1101, 0b1011, [78, 122, 182]),
        ]
        let slots = group(days, sigs)
        #expect(slots.count == 2)
        #expect(slots[0].top.id == "p2")
        #expect(slots[0].items.map(\.id) == ["p1", "p2", "p3"])
        #expect(slots[1].top.id == "p0")
    }

    @Test func neverOnTimeAloneAndSplitsDrift() {
        let days = [shot("t3", "2026-12-01T10:00:06Z"), shot("t2", "2026-12-01T10:00:03Z"), shot("t1", "2026-12-01T10:00:00Z")]
        #expect(group(days).count == 3)
        let train: [String: PhotoSignature?] = [
            "t1": sig(0, 0, [40, 140, 220]),
            "t2": sig((1 << 20) - 1, (1 << 20) - 1, [190, 90, 50]),
            "t3": sig((1 << 40) - 1, (1 << 40) - 1, [40, 180, 70]),
        ]
        #expect(group(days, train).count == 3)
        let drift: [String: PhotoSignature?] = [
            "t3": sig(0, 0, [100, 100, 100]),
            "t2": sig((1 << 16) - 1, 0, [100, 100, 100]),
            "t1": sig((1 << 32) - 1, 0, [100, 100, 100]),
        ]
        #expect(group(days, drift).count == 2)
    }

    @Test func noTimeVideosOrOffStaySeparate() {
        let days = [shot("u1", nil), shot("u2", nil), shot("v1", "2026-12-01T10:00:05Z", video: true), shot("v2", "2026-12-01T10:00:00Z", video: true)]
        #expect(group(days, [:]).count == 4)
        #expect(PhotoStacks.burstCandidates(days, factsOf: \.facts, isVideo: \.video).isEmpty)
        let same = sig(0, 0, [100, 120, 140])
        let burst = [shot("b2", "2026-12-01T10:00:04Z"), shot("b1", "2026-12-01T10:00:00Z")]
        #expect(group(burst, ["b1": same, "b2": same], enabled: false).count == 2)
    }

    @Test func keepsUnstackAndTopPick() {
        let burst = [shot("b2", "2026-12-01T10:00:04Z"), shot("b1", "2026-12-01T10:00:00Z")]
        let same = sig(0, 0, [100, 120, 140])
        let sigs: [String: PhotoSignature?] = ["b1": same, "b2": same]
        let key = PhotoStacks.stackKeyOf(["b1", "b2"])
        #expect(group(burst, sigs, topPicks: [key: "b2"])[0].top.id == "b2")
        #expect(group(burst, sigs, unstacked: [key]).count == 2)
    }
}
