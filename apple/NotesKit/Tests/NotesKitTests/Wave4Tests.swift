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

    @Test func clusterStateIncrementalMatchesBatchAndRescans() {
        let box = FaceBox(x: 0.1, y: 0.1, w: 0.3, h: 0.3)
        let ph1Faces = [
            UnassignedFace(id: "f1", photoId: "ph1", vaultId: "v1", box: box, descriptor: vec(1.0, 0.0), avatar: "a1"),
            UnassignedFace(id: "f2", photoId: "ph1", vaultId: "v1", box: box, descriptor: vec(0.95, 0.05), avatar: "a2"),
        ]
        let ph2Faces = [
            UnassignedFace(id: "f3", photoId: "ph2", vaultId: "v1", box: box, descriptor: vec(0.98, 0.02), avatar: "a3"),
            UnassignedFace(id: "f4", photoId: "ph2", vaultId: "v2", box: box, descriptor: vec(0.0, 1.0), avatar: "a4"),
        ]
        let ph3Faces = [
            UnassignedFace(id: "f5", photoId: "ph3", vaultId: "v1", box: box, descriptor: vec(0.90, 0.08), avatar: "a5"),
            UnassignedFace(id: "f6", photoId: "ph3", vaultId: "v2", box: box, descriptor: vec(0.02, 0.98), avatar: "a6"),
        ]

        var batchNext = 0
        let batch = PhotoPeople.assignFacesToPeople(
            existing: .empty,
            newFaces: ph1Faces + ph2Faces + ph3Faces,
            scannedPhotoIds: ["ph1", "ph2", "ph3"],
            now: 100,
            newPersonId: { batchNext += 1; return "p\(batchNext)" }
        )

        var incNext = 0
        let incGen: () -> String = { incNext += 1; return "p\(incNext)" }
        var incremental = PeopleData.empty
        var state = PhotoPeople.ClusterState(existing: incremental)
        state.assign(into: &incremental, faces: ph1Faces, photoId: "ph1", now: 100, newPersonId: incGen)
        state.assign(into: &incremental, faces: ph2Faces, photoId: "ph2", now: 100, newPersonId: incGen)
        state.assign(into: &incremental, faces: ph3Faces, photoId: "ph3", now: 100, newPersonId: incGen)

        #expect(incremental == batch)
        let byFace = Dictionary(uniqueKeysWithValues: incremental.faces.map { ($0.id, $0.personId) })
        #expect(byFace == ["f1": "p1", "f2": "p2", "f3": "p1", "f4": "p3", "f5": "p2", "f6": "p3"])

        // Rescanning an already-indexed photo replaces its faces without duplicating scanned IDs and rolls coverFaceId.
        let ph2Rescan = [
            UnassignedFace(id: "f3b", photoId: "ph2", vaultId: "v1", box: box, descriptor: vec(0.99, 0.01), avatar: "a3b"),
        ]
        state.assign(into: &incremental, faces: ph2Rescan, photoId: "ph2", now: 200, newPersonId: incGen)
        #expect(incremental.scanned == ["ph1", "ph2", "ph3"])
        #expect(incremental.faces.first(where: { $0.id == "f3b" })?.personId == "p1")
        #expect(incremental.faces.contains(where: { $0.id == "f4" }) == false)
        #expect(incremental.people.first(where: { $0.id == "p3" })?.coverFaceId == "f6")

        // Rescanning ph3 with no faces prunes now-empty p3 and rebuilds state so a later face creates a fresh person.
        state.assign(into: &incremental, faces: [], photoId: "ph3", now: 300, newPersonId: incGen)
        #expect(incremental.people.map(\.id) == ["p1", "p2"])
        let ph4Faces = [
            UnassignedFace(id: "f7", photoId: "ph4", vaultId: "v2", box: box, descriptor: vec(0.0, 1.0), avatar: "a7"),
        ]
        state.assign(into: &incremental, faces: ph4Faces, photoId: "ph4", now: 400, newPersonId: incGen)
        #expect(incremental.faces.first(where: { $0.id == "f7" })?.personId == "p4")
    }

    @Test func matchingPeopleVaultIsolationAndEdgeMutations() {
        var nextId = 0
        let gen: () -> String = { nextId += 1; return "p\(nextId)" }
        let box = FaceBox(x: 0.1, y: 0.1, w: 0.3, h: 0.3)

        var data = PhotoPeople.assignFacesToPeople(
            existing: .empty,
            newFaces: [
                UnassignedFace(id: "f1", photoId: "ph1", vaultId: "v1", box: box, descriptor: vec(1, 0), avatar: "a1"),
                UnassignedFace(id: "f2", photoId: "ph2", vaultId: "v2", box: box, descriptor: vec(0.99, 0.01), avatar: "a2"),
                UnassignedFace(id: "f3", photoId: "ph3", vaultId: "v2", box: box, descriptor: vec(0, 1), avatar: "a3"),
                UnassignedFace(id: "f4", photoId: "ph4", vaultId: "v1", box: box, descriptor: vec(-1, 0), avatar: "a4"),
            ],
            scannedPhotoIds: ["ph1", "ph2", "ph3", "ph4"],
            now: 100,
            newPersonId: gen
        )
        data = PhotoPeople.renamePerson(data, personId: "p1", name: "Alice Chen", now: 200)
        data = PhotoPeople.renamePerson(data, personId: "p2", name: "Bob Smith", now: 200)

        // Multi-token prefix matching with punctuation & case folding across allowed vaults.
        let allMatched = PhotoPeople.matchingPeople(data, allowedVaults: ["v1", "v2"], query: "  ALI-ch ")
        #expect(allMatched.map(\.id) == ["p1"])
        #expect(allMatched.first?.photoIds == ["ph1", "ph2"])

        // Vault isolation narrows matching person's photos and hides people whose faces live only in locked vaults.
        let v1Alice = PhotoPeople.matchingPeople(data, allowedVaults: ["v1"], query: "ali")
        #expect(v1Alice.map(\.id) == ["p1"])
        #expect(v1Alice.first?.photoIds == ["ph1"])
        #expect(PhotoPeople.matchingPeople(data, allowedVaults: ["v1"], query: "bob").isEmpty)

        // Empty, punctuation-only, or unmatched second-token queries return empty without leaking unnamed people.
        #expect(PhotoPeople.matchingPeople(data, allowedVaults: ["v1", "v2"], query: "  --- ").isEmpty)
        #expect(PhotoPeople.matchingPeople(data, allowedVaults: ["v1", "v2"], query: "alice zzz").isEmpty)

        // Merging a named source into an unnamed target adopts the source name.
        let merged = PhotoPeople.mergePeople(data, sourceId: "p1", into: "p3", now: 300)
        #expect(merged.people.first(where: { $0.id == "p3" })?.name == "Alice Chen")
        #expect(merged.people.contains(where: { $0.id == "p1" }) == false)

        // Removing a person's sole face deletes both the face and the empty person record.
        let pruned = PhotoPeople.removeFaceFromPerson(data, faceId: "f3", now: 400, newPersonId: gen)
        #expect(pruned.faces.contains(where: { $0.id == "f3" }) == false)
        #expect(pruned.people.contains(where: { $0.id == "p2" }) == false)
    }

    @Test func defaultPersonIdsAreUniqueLowercaseUUIDs() {
        let a = PhotoPeople.makePersonId()
        let b = PhotoPeople.makePersonId()
        #expect(a != b)
        #expect(a.hasPrefix("person-"))
        #expect(a == a.lowercased())
        #expect(UUID(uuidString: String(a.dropFirst("person-".count))) != nil)

        // The default factory names a person created by splitting off a face.
        let face = UnassignedFace(id: "f1", photoId: "ph1", vaultId: "v1", box: FaceBox(x: 0, y: 0, w: 0.2, h: 0.2), descriptor: vec(1), avatar: "")
        let other = UnassignedFace(id: "f2", photoId: "ph2", vaultId: "v1", box: FaceBox(x: 0, y: 0, w: 0.2, h: 0.2), descriptor: vec(1), avatar: "")
        let data = PhotoPeople.assignFacesToPeople(existing: .empty, newFaces: [face, other], scannedPhotoIds: ["ph1", "ph2"], now: 100)
        #expect(data.people.count == 1)
        #expect(data.people.allSatisfy { $0.id.hasPrefix("person-") })
        let split = PhotoPeople.removeFaceFromPerson(data, faceId: "f2", now: 200)
        #expect(split.people.count == 2)
        #expect(split.people.allSatisfy { $0.id.hasPrefix("person-") })
    }
}
