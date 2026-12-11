import Foundation

/// On-device People / face clustering domain model matching the web's `photoPeople.ts`:
/// runs 100% locally (including unlocked encrypted spaces), never leaves the device, and isolates locked vaults.
public struct FaceBox: Codable, Sendable, Hashable {
    public var x: Double
    public var y: Double
    public var w: Double
    public var h: Double

    public init(x: Double, y: Double, w: Double, h: Double) {
        self.x = x
        self.y = y
        self.w = w
        self.h = h
    }
}

public struct DetectedFace: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var photoId: String
    public var vaultId: String
    public var box: FaceBox
    /// Base64-encoded 128-dim Float32 face descriptor (512 bytes).
    public var descriptor: String
    public var personId: String
    /// Compact 96x96 JPEG data-URL avatar crop so People circles paint immediately offline.
    public var avatar: String

    public init(id: String, photoId: String, vaultId: String, box: FaceBox, descriptor: String, personId: String, avatar: String) {
        self.id = id
        self.photoId = photoId
        self.vaultId = vaultId
        self.box = box
        self.descriptor = descriptor
        self.personId = personId
        self.avatar = avatar
    }
}

public struct UnassignedFace: Sendable, Hashable {
    public var id: String
    public var photoId: String
    public var vaultId: String
    public var box: FaceBox
    public var descriptor: String
    public var avatar: String

    public init(id: String, photoId: String, vaultId: String, box: FaceBox, descriptor: String, avatar: String) {
        self.id = id
        self.photoId = photoId
        self.vaultId = vaultId
        self.box = box
        self.descriptor = descriptor
        self.avatar = avatar
    }
}

public struct PersonRecord: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var hidden: Bool?
    public var coverFaceId: String
    public var updatedAt: Int64

    public init(id: String, name: String, hidden: Bool? = nil, coverFaceId: String, updatedAt: Int64) {
        self.id = id
        self.name = name
        self.hidden = hidden
        self.coverFaceId = coverFaceId
        self.updatedAt = updatedAt
    }
}

public struct PeopleData: Codable, Sendable, Hashable {
    public var scanned: [String]
    public var faces: [DetectedFace]
    public var people: [PersonRecord]

    public static let empty = PeopleData(scanned: [], faces: [], people: [])

    public init(scanned: [String] = [], faces: [DetectedFace] = [], people: [PersonRecord] = []) {
        self.scanned = scanned
        self.faces = faces
        self.people = people
    }
}

public struct PersonSummary: Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var hidden: Bool
    public var avatar: String
    public var faceCount: Int
    public var photoIds: [String]

    public init(id: String, name: String, hidden: Bool, avatar: String, faceCount: Int, photoIds: [String]) {
        self.id = id
        self.name = name
        self.hidden = hidden
        self.avatar = avatar
        self.faceCount = faceCount
        self.photoIds = photoIds
    }
}

public enum PhotoPeople {
    /// Euclidean distance cutoff over L2-normalized 128-dim face descriptors.
    public static let defaultThreshold: Float = 0.54

    public static func encodeDescriptor(_ vec: [Float]) -> String {
        var bytes = Data(capacity: vec.count * 4)
        for v in vec {
            var le = v.bitPattern.littleEndian
            withUnsafeBytes(of: &le) { bytes.append(contentsOf: $0) }
        }
        return bytes.base64EncodedString()
    }

    public static func decodeDescriptor(_ b64: String?) -> [Float]? {
        guard let b64, !b64.isEmpty, let data = Data(base64Encoded: b64), !data.isEmpty, data.count % 4 == 0 else { return nil }
        let count = data.count / 4
        var out = [Float]()
        out.reserveCapacity(count)
        data.withUnsafeBytes { raw in
            for i in 0..<count {
                let bits = raw.loadUnaligned(fromByteOffset: i * 4, as: UInt32.self)
                let f = Float(bitPattern: UInt32(littleEndian: bits))
                if !f.isFinite { return }
                out.append(f)
            }
        }
        guard out.count == count else { return nil }
        return out
    }

    public static func faceDistance(_ a: [Float], _ b: [Float]) -> Float {
        guard !a.isEmpty, a.count == b.count else { return .infinity }
        var sum: Float = 0
        for i in 0..<a.count {
            let d = a[i] - b[i]
            sum += d * d
        }
        return sum.squareRoot()
    }

    private static func centroidOf(_ vectors: [[Float]]) -> [Float]? {
        guard let first = vectors.first, !first.isEmpty else { return nil }
        let dim = first.count
        var out = [Float](repeating: 0, count: dim)
        var count = 0
        for v in vectors where v.count == dim {
            for i in 0..<dim { out[i] += v[i] }
            count += 1
        }
        guard count > 0 else { return nil }
        let inv = 1.0 / Float(count)
        for i in 0..<dim { out[i] *= inv }
        return out
    }

    /// Assigns newly detected faces to existing People clusters (or creates new clusters) while recording scanned photo IDs.
    /// Enforces that two distinct faces in the same photo never collapse onto the same person.
    public static func assignFacesToPeople(
        existing: PeopleData,
        newFaces: [UnassignedFace],
        scannedPhotoIds: [String],
        now: Int64 = Repository.milliseconds(),
        newPersonId: () -> String = { "person-\(UUID().uuidString.lowercased())" },
        threshold: Float = defaultThreshold
    ) -> PeopleData {
        var scannedSet = Set(existing.scanned)
        for pid in scannedPhotoIds { scannedSet.insert(pid) }

        let rescanning = Set(scannedPhotoIds)
        let keptFaces = existing.faces.filter { !rescanning.contains($0.photoId) }
        var people = existing.people
        var peopleById = Dictionary(people.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })

        var personVecs: [String: [[Float]]] = [:]
        var photoPeople: [String: Set<String>] = [:]
        for f in keptFaces {
            if let v = decodeDescriptor(f.descriptor) {
                personVecs[f.personId, default: []].append(v)
            }
            photoPeople[f.photoId, default: []].insert(f.personId)
        }
        var centroids: [String: [Float]] = [:]
        for (pid, vecs) in personVecs {
            if let c = centroidOf(vecs) { centroids[pid] = c }
        }

        var assigned = keptFaces
        for face in newFaces {
            let vec = decodeDescriptor(face.descriptor)
            var usedInPhoto = photoPeople[face.photoId] ?? []
            var bestId: String? = nil
            var bestDist = threshold
            if let vec {
                for (pid, centroid) in centroids where !usedInPhoto.contains(pid) && peopleById[pid] != nil {
                    let dist = faceDistance(vec, centroid)
                    if dist <= bestDist {
                        bestDist = dist
                        bestId = pid
                    }
                }
            }
            let targetId: String
            if let bestId {
                targetId = bestId
            } else {
                let createdId = newPersonId()
                let created = PersonRecord(id: createdId, name: "", hidden: nil, coverFaceId: face.id, updatedAt: now)
                people.append(created)
                peopleById[createdId] = created
                targetId = createdId
            }
            assigned.append(DetectedFace(
                id: face.id, photoId: face.photoId, vaultId: face.vaultId,
                box: face.box, descriptor: face.descriptor, personId: targetId, avatar: face.avatar
            ))
            usedInPhoto.insert(targetId)
            photoPeople[face.photoId] = usedInPhoto
            if let vec {
                var list = personVecs[targetId] ?? []
                list.append(vec)
                personVecs[targetId] = list
                if let c = centroidOf(list) { centroids[targetId] = c }
            }
        }

        return pruneEmptyPeople(PeopleData(scanned: Array(scannedSet), faces: assigned, people: people))
    }

    /// Incremental clustering state initialized once from existing `PeopleData` so scanning N photos
    /// assigns faces in O(people * dim) per face instead of re-decoding all stored faces on every photo.
    public struct ClusterState: Sendable {
        private struct CentroidAcc: Sendable {
            var sum: [Float]
            var count: Int
            var mean: [Float]
        }

        public private(set) var scanned: Set<String>
        private var peopleIds: Set<String>
        private var centroidState: [String: CentroidAcc]
        private var photoPeople: [String: Set<String>]

        public init(existing: PeopleData) {
            self.scanned = Set(existing.scanned)
            self.peopleIds = Set(existing.people.map(\.id))
            self.photoPeople = [:]
            var sums: [String: [Float]] = [:]
            var counts: [String: Int] = [:]
            for f in existing.faces {
                photoPeople[f.photoId, default: []].insert(f.personId)
                if let v = PhotoPeople.decodeDescriptor(f.descriptor), !v.isEmpty {
                    if var sum = sums.removeValue(forKey: f.personId) {
                        if v.count == sum.count {
                            for i in 0..<sum.count { sum[i] += v[i] }
                            counts[f.personId, default: 0] += 1
                        }
                        sums[f.personId] = sum
                    } else {
                        sums[f.personId] = v
                        counts[f.personId] = 1
                    }
                }
            }
            self.centroidState = [:]
            self.centroidState.reserveCapacity(sums.count)
            for (pid, sum) in sums {
                guard let count = counts[pid], count > 0 else { continue }
                let inv = 1.0 / Float(count)
                var mean = sum
                for i in 0..<mean.count { mean[i] *= inv }
                self.centroidState[pid] = CentroidAcc(sum: sum, count: count, mean: mean)
            }
        }

        /// Assigns newly detected faces for `photoId` directly into `data`, matching `assignFacesToPeople` semantics.
        public mutating func assign(
            into data: inout PeopleData,
            faces newFaces: [UnassignedFace],
            photoId: String,
            now: Int64 = Repository.milliseconds(),
            newPersonId: () -> String = { "person-\(UUID().uuidString.lowercased())" },
            threshold: Float = PhotoPeople.defaultThreshold
        ) {
            if scanned.insert(photoId).inserted {
                data.scanned.append(photoId)
            }
            // Rare rescan path: if `photoId` already had faces, fall back to full assign and rebuild state.
            if photoPeople[photoId] != nil {
                data = PhotoPeople.assignFacesToPeople(
                    existing: data,
                    newFaces: newFaces,
                    scannedPhotoIds: [photoId],
                    now: now,
                    newPersonId: newPersonId,
                    threshold: threshold
                )
                self = ClusterState(existing: data)
                return
            }

            guard !newFaces.isEmpty else { return }

            for face in newFaces {
                let vec = PhotoPeople.decodeDescriptor(face.descriptor)
                var usedInPhoto = photoPeople[face.photoId] ?? []
                var bestId: String? = nil
                var bestDist = threshold
                if let vec {
                    for (pid, acc) in centroidState where !usedInPhoto.contains(pid) && peopleIds.contains(pid) {
                        let dist = PhotoPeople.faceDistance(vec, acc.mean)
                        if dist <= bestDist {
                            bestDist = dist
                            bestId = pid
                        }
                    }
                }
                let targetId: String
                if let bestId {
                    targetId = bestId
                } else {
                    let createdId = newPersonId()
                    let created = PersonRecord(id: createdId, name: "", hidden: nil, coverFaceId: face.id, updatedAt: now)
                    data.people.append(created)
                    peopleIds.insert(createdId)
                    targetId = createdId
                }
                data.faces.append(DetectedFace(
                    id: face.id, photoId: face.photoId, vaultId: face.vaultId,
                    box: face.box, descriptor: face.descriptor, personId: targetId, avatar: face.avatar
                ))
                usedInPhoto.insert(targetId)
                photoPeople[face.photoId] = usedInPhoto
                if let vec, !vec.isEmpty {
                    if var acc = centroidState.removeValue(forKey: targetId) {
                        if vec.count == acc.sum.count {
                            acc.count += 1
                            let inv = 1.0 / Float(acc.count)
                            for i in 0..<vec.count {
                                let s = acc.sum[i] + vec[i]
                                acc.sum[i] = s
                                acc.mean[i] = s * inv
                            }
                        }
                        centroidState[targetId] = acc
                    } else {
                        centroidState[targetId] = CentroidAcc(sum: vec, count: 1, mean: vec)
                    }
                }
            }
        }
    }

    private static func pruneEmptyPeople(_ data: PeopleData) -> PeopleData {
        var facesByPerson: [String: [DetectedFace]] = [:]
        for f in data.faces { facesByPerson[f.personId, default: []].append(f) }
        var kept: [PersonRecord] = []
        for var p in data.people {
            guard let list = facesByPerson[p.id], !list.isEmpty else { continue }
            if !list.contains(where: { $0.id == p.coverFaceId }) {
                p.coverFaceId = list[0].id
            }
            kept.append(p)
        }
        return PeopleData(scanned: data.scanned, faces: data.faces, people: kept)
    }

    public static func renamePerson(_ data: PeopleData, personId: String, name: String, now: Int64 = Repository.milliseconds()) -> PeopleData {
        let trimmed = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(60))
        return PeopleData(
            scanned: data.scanned,
            faces: data.faces,
            people: data.people.map { p in
                guard p.id == personId else { return p }
                var next = p
                next.name = trimmed
                next.updatedAt = now
                return next
            }
        )
    }

    /// Merges `sourceId` into `targetId`, preserving `targetId`'s name (or adopting `sourceId`'s if unnamed).
    public static func mergePeople(_ data: PeopleData, sourceId: String, into targetId: String, now: Int64 = Repository.milliseconds()) -> PeopleData {
        guard sourceId != targetId,
              let source = data.people.first(where: { $0.id == sourceId }),
              let target = data.people.first(where: { $0.id == targetId }) else {
            return data
        }
        let nextName = target.name.isEmpty ? source.name : target.name
        let faces = data.faces.map { f -> DetectedFace in
            guard f.personId == sourceId else { return f }
            var copy = f
            copy.personId = targetId
            return copy
        }
        let people = data.people.compactMap { p -> PersonRecord? in
            if p.id == sourceId { return nil }
            if p.id == targetId {
                return PersonRecord(id: p.id, name: nextName, hidden: false, coverFaceId: p.coverFaceId, updatedAt: now)
            }
            return p
        }
        return pruneEmptyPeople(PeopleData(scanned: data.scanned, faces: faces, people: people))
    }

    /// Detaches a mis-clustered face ("Not this person") into its own separate person group (or removes if singleton).
    public static func removeFaceFromPerson(
        _ data: PeopleData,
        faceId: String,
        now: Int64 = Repository.milliseconds(),
        newPersonId: () -> String = { "person-\(UUID().uuidString.lowercased())" }
    ) -> PeopleData {
        guard let target = data.faces.first(where: { $0.id == faceId }) else { return data }
        let siblings = data.faces.filter { $0.personId == target.personId }
        if siblings.count <= 1 {
            return pruneEmptyPeople(PeopleData(scanned: data.scanned, faces: data.faces.filter { $0.id != faceId }, people: data.people))
        }
        let splitId = newPersonId()
        let faces = data.faces.map { f -> DetectedFace in
            guard f.id == faceId else { return f }
            var copy = f
            copy.personId = splitId
            return copy
        }
        let people = data.people + [PersonRecord(id: splitId, name: "", hidden: nil, coverFaceId: faceId, updatedAt: now)]
        return pruneEmptyPeople(PeopleData(scanned: data.scanned, faces: faces, people: people))
    }

    public static func toggleHidePerson(_ data: PeopleData, personId: String, now: Int64 = Repository.milliseconds()) -> PeopleData {
        PeopleData(
            scanned: data.scanned,
            faces: data.faces,
            people: data.people.map { p in
                guard p.id == personId else { return p }
                var next = p
                next.hidden = !(p.hidden == true)
                next.updatedAt = now
                return next
            }
        )
    }

    /// Visible People groups restricted strictly to faces inside `allowedVaults` (locked vaults never leak).
    public static func visiblePeople(_ data: PeopleData, allowedVaults: Set<String>, includeHidden: Bool = false) -> [PersonSummary] {
        var facesByPerson: [String: [DetectedFace]] = [:]
        for f in data.faces where allowedVaults.contains(f.vaultId) {
            facesByPerson[f.personId, default: []].append(f)
        }
        var out: [PersonSummary] = []
        for p in data.people {
            if p.hidden == true && !includeHidden { continue }
            guard let faces = facesByPerson[p.id], !faces.isEmpty else { continue }
            let cover = faces.first { $0.id == p.coverFaceId } ?? faces[0]
            var seenPhotos = Set<String>()
            var photoIds: [String] = []
            for f in faces where seenPhotos.insert(f.photoId).inserted {
                photoIds.append(f.photoId)
            }
            out.append(PersonSummary(
                id: p.id, name: p.name, hidden: p.hidden == true, avatar: cover.avatar,
                faceCount: faces.count, photoIds: photoIds
            ))
        }
        out.sort { a, b in
            let aNamed = !a.name.isEmpty
            let bNamed = !b.name.isEmpty
            if aNamed != bNamed { return aNamed }
            if a.photoIds.count != b.photoIds.count { return a.photoIds.count > b.photoIds.count }
            return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }
        return out
    }

    /// People detected in one specific photo (within allowed spaces).
    public static func peopleInPhoto(_ data: PeopleData, photoId: String, allowedVaults: Set<String>) -> [(face: DetectedFace, person: PersonRecord)] {
        let byId = Dictionary(data.people.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var out: [(DetectedFace, PersonRecord)] = []
        for f in data.faces where f.photoId == photoId && allowedVaults.contains(f.vaultId) {
            if let p = byId[f.personId] { out.append((f, p)) }
        }
        return out
    }

    private static func tokenize(_ text: String) -> [String] {
        text.lowercased()
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
    }

    private static func nameMatches(_ name: String, queryTokens qTokens: [String]) -> Bool {
        guard !name.isEmpty else { return false }
        let pTokens = tokenize(name)
        return qTokens.allSatisfy { q in pTokens.contains { $0.hasPrefix(q) } }
    }

    /// Photo IDs belonging to any named person in `people` matching every token in `query` (prefix match).
    public static func photosMatchingPersonQuery(in people: [PersonSummary], query: String) -> Set<String> {
        let qTokens = tokenize(query)
        guard !qTokens.isEmpty else { return [] }
        var out = Set<String>()
        for person in people where nameMatches(person.name, queryTokens: qTokens) {
            out.formUnion(person.photoIds)
        }
        return out
    }

    /// Photo IDs belonging to any named person matching every token in `query` (prefix match).
    public static func photosMatchingPersonQuery(_ data: PeopleData, allowedVaults: Set<String>, query: String) -> Set<String> {
        let qTokens = tokenize(query)
        guard !qTokens.isEmpty else { return [] }
        let matchedIds = Set(data.people.lazy.filter { nameMatches($0.name, queryTokens: qTokens) }.map(\.id))
        guard !matchedIds.isEmpty else { return [] }
        var out = Set<String>()
        for f in data.faces where matchedIds.contains(f.personId) && allowedVaults.contains(f.vaultId) {
            out.insert(f.photoId)
        }
        return out
    }

    /// Matching named people for a query (for Global Search snippets).
    /// Matches person name tokens before collecting faces so non-matching queries never scan `data.faces`.
    public static func matchingPeople(_ data: PeopleData, allowedVaults: Set<String>, query: String) -> [PersonSummary] {
        let qTokens = tokenize(query)
        guard !qTokens.isEmpty else { return [] }
        let matchedRecords = data.people.filter { nameMatches($0.name, queryTokens: qTokens) }
        guard !matchedRecords.isEmpty else { return [] }
        let matchedIds = Set(matchedRecords.map(\.id))
        var facesByPerson: [String: [DetectedFace]] = [:]
        for f in data.faces where matchedIds.contains(f.personId) && allowedVaults.contains(f.vaultId) {
            facesByPerson[f.personId, default: []].append(f)
        }
        var out: [PersonSummary] = []
        for p in matchedRecords {
            guard let faces = facesByPerson[p.id], !faces.isEmpty else { continue }
            let cover = faces.first { $0.id == p.coverFaceId } ?? faces[0]
            var seenPhotos = Set<String>()
            var photoIds: [String] = []
            for f in faces where seenPhotos.insert(f.photoId).inserted {
                photoIds.append(f.photoId)
            }
            out.append(PersonSummary(
                id: p.id, name: p.name, hidden: p.hidden == true, avatar: cover.avatar,
                faceCount: faces.count, photoIds: photoIds
            ))
        }
        out.sort { a, b in
            if a.photoIds.count != b.photoIds.count { return a.photoIds.count > b.photoIds.count }
            return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }
        return out
    }

    /// Returns a subset of `data` containing only faces (and referenced people/scanned IDs) belonging to `vaults`.
    public static func subset(_ data: PeopleData, vaults: Set<String>, scannedInVaults: Set<String>? = nil) -> PeopleData {
        let faces = data.faces.filter { vaults.contains($0.vaultId) }
        let personIds = Set(faces.map(\.personId))
        let people = data.people.filter { personIds.contains($0.id) }
        let facePhotos = Set(faces.map(\.photoId))
        let scanned = data.scanned.filter { pid in
            if let s = scannedInVaults { return s.contains(pid) || facePhotos.contains(pid) }
            return facePhotos.contains(pid)
        }
        return PeopleData(scanned: scanned, faces: faces, people: people)
    }

    /// Returns a copy of `data` with all faces (and orphaned people/scanned photo IDs) from `vaults` evicted.
    public static func excluding(_ data: PeopleData, vaults: Set<String>, photoIdsToDrop: Set<String> = []) -> PeopleData {
        let droppedPhotos = Set(data.faces.filter { vaults.contains($0.vaultId) }.map(\.photoId)).union(photoIdsToDrop)
        let faces = data.faces.filter { !vaults.contains($0.vaultId) }
        let keptPersonIds = Set(faces.map(\.personId))
        let people = data.people.filter { keptPersonIds.contains($0.id) }
        let scanned = data.scanned.filter { !droppedPhotos.contains($0) }
        return PeopleData(scanned: scanned, faces: faces, people: people)
    }

    /// Merges a decrypted/unlocked vault partition into `base`, deduplicating faces, people, and scanned IDs.
    public static func merging(_ base: PeopleData, with addition: PeopleData) -> PeopleData {
        var scanned = base.scanned
        var scannedSet = Set(scanned)
        for s in addition.scanned where scannedSet.insert(s).inserted { scanned.append(s) }

        var faceById = Dictionary(base.faces.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for f in addition.faces { faceById[f.id] = f }

        var personById = Dictionary(base.people.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for p in addition.people where personById[p.id] == nil { personById[p.id] = p }

        return PeopleData(
            scanned: scanned,
            faces: Array(faceById.values),
            people: Array(personById.values)
        )
    }
}
