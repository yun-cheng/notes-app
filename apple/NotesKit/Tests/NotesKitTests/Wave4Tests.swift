import Foundation
import Testing

@testable import NotesKit

@Suite struct Wave4Tests {
    private func vec(_ first: Float, _ second: Float = 0) -> String {
        var v = [Float](repeating: 0, count: 128)
        v[0] = first
        v[1] = second
        return PhotoPeople.encodeDescriptor(v)
    }

    @Test func descriptorRoundTripAndDistance() {
        let v: [Float] = (0..<128).map { Float($0) / 128.0 }
        let b64 = PhotoPeople.encodeDescriptor(v)
        let decoded = PhotoPeople.decodeDescriptor(b64)
        #expect(decoded == v)
        #expect(PhotoPeople.faceDistance(v, v) == 0)

        var withNaN = v
        withNaN[5] = .nan
        #expect(PhotoPeople.decodeDescriptor(PhotoPeople.encodeDescriptor(withNaN)) == nil)
        var withInf = v
        withInf[7] = .infinity
        #expect(PhotoPeople.decodeDescriptor(PhotoPeople.encodeDescriptor(withInf)) == nil)
    }

    @Test func vaultPartitioningSubsetExcludingMerging() {
        var nextId = 0
        let gen: () -> String = { nextId += 1; return "p\(nextId)" }
        let box = FaceBox(x: 0.1, y: 0.1, w: 0.3, h: 0.3)
        let data = PhotoPeople.assignFacesToPeople(
            existing: .empty,
            newFaces: [
                UnassignedFace(id: "f1", photoId: "ph1", vaultId: "v1", box: box, descriptor: vec(1, 0), avatar: "a1"),
                UnassignedFace(id: "f2", photoId: "ph2", vaultId: "v2", box: box, descriptor: vec(0, 1), avatar: "a2"),
            ],
            scannedPhotoIds: ["ph1", "ph2"],
            now: 100,
            newPersonId: gen
        )
        let v2Only = PhotoPeople.subset(data, vaults: ["v2"], scannedInVaults: ["ph2"])
        #expect(v2Only.faces.map(\.id) == ["f2"])
        #expect(v2Only.scanned == ["ph2"])

        let withoutV2 = PhotoPeople.excluding(data, vaults: ["v2"], photoIdsToDrop: ["ph2"])
        #expect(withoutV2.faces.map(\.id) == ["f1"])
        #expect(withoutV2.scanned == ["ph1"])

        let remerged = PhotoPeople.merging(withoutV2, with: v2Only)
        #expect(Set(remerged.faces.map(\.id)) == Set(["f1", "f2"]))
        #expect(Set(remerged.scanned) == Set(["ph1", "ph2"]))
    }

    @Test func clusteringSamePhotoExclusionAndOperations() {
        var nextId = 0
        let gen: () -> String = { nextId += 1; return "p\(nextId)" }
        let box = FaceBox(x: 0.1, y: 0.1, w: 0.3, h: 0.3)

        // Two nearly identical faces in the SAME photo must not collapse to the same person.
        var data = PhotoPeople.assignFacesToPeople(
            existing: .empty,
            newFaces: [
                UnassignedFace(id: "f1", photoId: "ph1", vaultId: "v1", box: box, descriptor: vec(1.0, 0.0), avatar: "a1"),
                UnassignedFace(id: "f2", photoId: "ph1", vaultId: "v1", box: box, descriptor: vec(0.99, 0.05), avatar: "a2"),
            ],
            scannedPhotoIds: ["ph1"],
            now: 100,
            newPersonId: gen
        )
        #expect(data.people.count == 2)

        // A third face in a DIFFERENT photo close to f1 clusters with p1.
        data = PhotoPeople.assignFacesToPeople(
            existing: data,
            newFaces: [
                UnassignedFace(id: "f3", photoId: "ph2", vaultId: "v2", box: box, descriptor: vec(1.0, 0.01), avatar: "a3"),
            ],
            scannedPhotoIds: ["ph2"],
            now: 200,
            newPersonId: gen
        )
        #expect(data.people.count == 2)

        // Rename p1 to "Alice"
        data = PhotoPeople.renamePerson(data, personId: "p1", name: "Alice Chen", now: 300)
        // Strict vault isolation: only v1 unlocked -> only ph1 shows, v2 hidden.
        let v1Only = PhotoPeople.visiblePeople(data, allowedVaults: ["v1"])
        #expect(v1Only.first?.name == "Alice Chen")
        #expect(v1Only.first?.photoIds == ["ph1"])

        // Prefix name search
        #expect(PhotoPeople.photosMatchingPersonQuery(data, allowedVaults: ["v1", "v2"], query: "ali ch") == Set(["ph1", "ph2"]))
        #expect(PhotoPeople.photosMatchingPersonQuery(data, allowedVaults: ["v1"], query: "ali") == Set(["ph1"]))

        // Detach ("Not this person")
        data = PhotoPeople.removeFaceFromPerson(data, faceId: "f3", now: 400, newPersonId: gen)
        #expect(data.people.count == 3)

        // Merge back
        data = PhotoPeople.mergePeople(data, sourceId: "p3", into: "p1", now: 500)
        #expect(data.people.count == 2)
        #expect(PhotoPeople.visiblePeople(data, allowedVaults: ["v1", "v2"]).first?.photoIds.count == 2)

        // Hide
        data = PhotoPeople.toggleHidePerson(data, personId: "p2", now: 600)
        #expect(PhotoPeople.visiblePeople(data, allowedVaults: ["v1", "v2"], includeHidden: false).count == 1)
        #expect(PhotoPeople.visiblePeople(data, allowedVaults: ["v1", "v2"], includeHidden: true).count == 2)
    }
}
