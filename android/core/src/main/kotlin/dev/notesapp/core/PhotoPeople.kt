package dev.notesapp.core

import kotlinx.serialization.Serializable
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import kotlin.math.sqrt

@Serializable
data class FaceBox(val x: Float, val y: Float, val w: Float, val h: Float)

@Serializable
data class DetectedFace(
    val id: String,
    val photoId: String,
    val vaultId: String,
    val box: FaceBox,
    /** Base64-encoded 128-dim little-endian Float32 face descriptor. */
    val descriptor: String,
    val personId: String,
    /** Compact 96x96 JPEG data-URL avatar crop for instant offline rendering. */
    val avatar: String,
)

@Serializable
data class PersonRecord(
    val id: String,
    val name: String,
    val hidden: Boolean = false,
    val coverFaceId: String,
    val updatedAt: Long,
)

@Serializable
data class PeopleData(
    val scanned: List<String> = emptyList(),
    val faces: List<DetectedFace> = emptyList(),
    val people: List<PersonRecord> = emptyList(),
)

data class PersonSummary(
    val id: String,
    val name: String,
    val hidden: Boolean,
    val avatar: String,
    val photoIds: List<String>,
)

data class NewDetectedFace(
    val id: String,
    val photoId: String,
    val vaultId: String,
    val box: FaceBox,
    val descriptor: String,
    val avatar: String,
)

/**
 * On-device People / face clustering domain logic ported directly from `src/domain/photoPeople.ts`.
 * Runs 100% locally and works in unlocked encrypted spaces without ever sending face data to the server.
 */
object PhotoPeople {
    val EMPTY = PeopleData()
    const val FACE_DISTANCE_THRESHOLD = 0.54f

    fun encodeDescriptor(vec: FloatArray): String {
        val buf = ByteBuffer.allocate(vec.size * 4).order(ByteOrder.LITTLE_ENDIAN)
        for (v in vec) buf.putFloat(v)
        return b64(buf.array())
    }

    fun decodeDescriptor(b64: String?): FloatArray? {
        if (b64.isNullOrEmpty()) return null
        val bytes = unb64(b64) ?: return null
        if (bytes.isEmpty() || bytes.size % 4 != 0) return null
        val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        return FloatArray(bytes.size / 4) { buf.getFloat() }
    }

    fun faceDistance(a: FloatArray, b: FloatArray): Float {
        if (a.isEmpty() || a.size != b.size) return Float.POSITIVE_INFINITY
        var sum = 0.0
        for (i in a.indices) {
            val d = (a[i] - b[i]).toDouble()
            sum += d * d
        }
        return sqrt(sum).toFloat()
    }

    /**
     * Assigns newly detected faces to existing People clusters (or creates new clusters) while recording scanned photo IDs.
     * Enforces that:
     * - Two distinct faces in the same photo never collapse onto the same person.
     * - Faces are clustered strictly within their encryption scope (`vaultScopeOf(vaultId)`), so encrypted
     *   vault faces never cluster into open-space people or another encrypted vault's people.
     */
    fun assignFacesToPeople(
        existing: PeopleData,
        newFaces: List<NewDetectedFace>,
        scannedPhotoIds: List<String>,
        now: Long = System.currentTimeMillis(),
        newPersonId: () -> String = { "person-${UUID.randomUUID()}" },
        threshold: Float = FACE_DISTANCE_THRESHOLD,
        vaultScopeOf: (String) -> String? = { null },
    ): PeopleData {
        val scannedSet = LinkedHashSet(existing.scanned)
        scannedSet.addAll(scannedPhotoIds)

        val rescanning = scannedPhotoIds.toSet()
        val keptFaces = existing.faces.filterNot { it.photoId in rescanning }
        if (newFaces.isEmpty()) {
            if (keptFaces.size == existing.faces.size) {
                return if (scannedSet.size == existing.scanned.size) existing else existing.copy(scanned = scannedSet.toList())
            }
            return pruneEmptyPeople(PeopleData(scannedSet.toList(), keptFaces, existing.people))
        }
        val people = existing.people.toMutableList()
        val peopleById = people.associateBy { it.id }.toMutableMap()

        val personSums = HashMap<String, FloatArray>()
        val personScopes = HashMap<String, MutableSet<String?>>()
        val photoPeople = HashMap<String, MutableSet<String>>()
        for (f in keptFaces) {
            decodeDescriptor(f.descriptor)?.let { v ->
                val sum = personSums.getOrPut(f.personId) { FloatArray(v.size) }
                if (sum.size == v.size) for (i in v.indices) sum[i] += v[i]
            }
            personScopes.getOrPut(f.personId) { mutableSetOf() }.add(vaultScopeOf(f.vaultId))
            photoPeople.getOrPut(f.photoId) { mutableSetOf() }.add(f.personId)
        }
        fun normalized(sum: FloatArray): FloatArray? {
            var normSq = 0.0
            for (v in sum) normSq += v * v
            if (normSq <= 1e-12) return null
            val inv = (1.0 / sqrt(normSq)).toFloat()
            return FloatArray(sum.size) { sum[it] * inv }
        }
        val centroids = HashMap<String, FloatArray>()
        for ((pid, sum) in personSums) {
            normalized(sum)?.let { centroids[pid] = it }
        }

        val assigned = keptFaces.toMutableList()
        for (face in newFaces) {
            val vec = decodeDescriptor(face.descriptor)
            val faceScope = vaultScopeOf(face.vaultId)
            val usedInPhoto = photoPeople.getOrPut(face.photoId) { mutableSetOf() }
            var bestId: String? = null
            var bestDist = threshold
            if (vec != null) {
                for ((pid, centroid) in centroids) {
                    if (pid in usedInPhoto || pid !in peopleById) continue
                    val scopes = personScopes[pid]
                    if (scopes != null && (scopes.size != 1 || faceScope !in scopes)) continue
                    val dist = faceDistance(vec, centroid)
                    if (dist <= bestDist) {
                        bestDist = dist
                        bestId = pid
                    }
                }
            }
            if (bestId == null) {
                bestId = newPersonId()
                val created = PersonRecord(id = bestId, name = "", coverFaceId = face.id, updatedAt = now)
                people.add(created)
                peopleById[bestId] = created
            }
            assigned.add(DetectedFace(face.id, face.photoId, face.vaultId, face.box, face.descriptor, bestId, face.avatar))
            usedInPhoto.add(bestId)
            personScopes.getOrPut(bestId) { mutableSetOf() }.add(faceScope)
            if (vec != null) {
                val sum = personSums.getOrPut(bestId) { FloatArray(vec.size) }
                if (sum.size == vec.size) {
                    for (i in vec.indices) sum[i] += vec[i]
                    normalized(sum)?.let { centroids[bestId] = it }
                }
            }
        }

        return pruneEmptyPeople(PeopleData(scannedSet.toList(), assigned, people))
    }

    private fun pruneEmptyPeople(data: PeopleData): PeopleData {
        val facesByPerson = data.faces.groupBy { it.personId }
        val kept = mutableListOf<PersonRecord>()
        for (p in data.people) {
            val list = facesByPerson[p.id]
            if (list.isNullOrEmpty()) continue
            val hasCover = list.any { it.id == p.coverFaceId }
            kept.add(if (hasCover) p else p.copy(coverFaceId = list[0].id))
        }
        return PeopleData(data.scanned, data.faces, kept)
    }

    /**
     * Extracts only the faces, people, and scanned photo IDs belonging to [vaults] (for per-vault sealed storage).
     */
    fun subset(
        data: PeopleData,
        vaults: Set<String>,
        scannedInVaults: Set<String> = emptySet(),
    ): PeopleData {
        if (vaults.isEmpty() && scannedInVaults.isEmpty()) return EMPTY
        val keptFaces = data.faces.filter { it.vaultId in vaults }
        val facePhotoIds = keptFaces.mapTo(HashSet()) { it.photoId }
        val scanned = data.scanned.filter { it in scannedInVaults || it in facePhotoIds }
        val keepPersonIds = keptFaces.mapTo(HashSet()) { it.personId }
        val people = data.people.filter { it.id in keepPersonIds }
        return pruneEmptyPeople(PeopleData(scanned, keptFaces, people))
    }

    /**
     * Drops all faces belonging to [vaults], removes [photoIdsToDrop] plus any removed faces' photo IDs from
     * `scanned`, and prunes people that have no remaining faces (re-picking `coverFaceId` if needed).
     */
    fun excluding(
        data: PeopleData,
        vaults: Set<String>,
        photoIdsToDrop: Set<String> = emptySet(),
    ): PeopleData {
        if (vaults.isEmpty() && photoIdsToDrop.isEmpty()) return data
        val dropPhotos = HashSet(photoIdsToDrop)
        val keptFaces = ArrayList<DetectedFace>(data.faces.size)
        for (f in data.faces) {
            if (f.vaultId in vaults) {
                dropPhotos.add(f.photoId)
            } else {
                keptFaces.add(f)
            }
        }
        val keptFacePhotos = keptFaces.mapTo(HashSet()) { it.photoId }
        val keptScanned = data.scanned.filter { it !in dropPhotos || it in keptFacePhotos }
        return pruneEmptyPeople(PeopleData(keptScanned, keptFaces, data.people))
    }

    /**
     * Merges [addition] into [base], unioning `scanned`, merging `faces` by ID, and merging `people` by ID
     * (preferring the newer `updatedAt` or non-blank name when a person ID appears in both).
     */
    fun merging(base: PeopleData, addition: PeopleData): PeopleData {
        if (addition.scanned.isEmpty() && addition.faces.isEmpty() && addition.people.isEmpty()) return base
        if (base.scanned.isEmpty() && base.faces.isEmpty() && base.people.isEmpty()) return addition
        val scanned = LinkedHashSet<String>(base.scanned.size + addition.scanned.size)
        scanned.addAll(base.scanned)
        scanned.addAll(addition.scanned)

        val facesById = LinkedHashMap<String, DetectedFace>(base.faces.size + addition.faces.size)
        for (f in base.faces) facesById[f.id] = f
        for (f in addition.faces) facesById[f.id] = f

        val peopleById = LinkedHashMap<String, PersonRecord>(base.people.size + addition.people.size)
        for (p in base.people) peopleById[p.id] = p
        for (p in addition.people) {
            val prev = peopleById[p.id]
            peopleById[p.id] = when {
                prev == null -> p
                p.updatedAt > prev.updatedAt -> p.copy(name = p.name.ifBlank { prev.name })
                else -> prev.copy(name = prev.name.ifBlank { p.name })
            }
        }
        return pruneEmptyPeople(PeopleData(scanned.toList(), facesById.values.toList(), peopleById.values.toList()))
    }

    /** Returns the set of encryption scopes represented by [personId]'s faces (empty if no faces). */
    fun personEncryptionScopes(data: PeopleData, personId: String, vaultScopeOf: (String) -> String?): Set<String?> {
        val out = HashSet<String?>()
        for (f in data.faces) {
            if (f.personId == personId) out.add(vaultScopeOf(f.vaultId))
        }
        return out
    }

    /** True when two people belong to the exact same encryption scope and can be safely merged. */
    fun canMergePeople(
        data: PeopleData,
        sourceId: String,
        targetId: String,
        vaultScopeOf: (String) -> String? = { null },
    ): Boolean {
        if (sourceId == targetId) return false
        val srcScopes = personEncryptionScopes(data, sourceId, vaultScopeOf)
        val dstScopes = personEncryptionScopes(data, targetId, vaultScopeOf)
        if (srcScopes.isEmpty() || dstScopes.isEmpty()) return true
        return srcScopes == dstScopes && srcScopes.size == 1
    }

    fun renamePerson(data: PeopleData, personId: String, name: String, now: Long = System.currentTimeMillis()): PeopleData {
        val trimmed = name.trim().take(60)
        return data.copy(people = data.people.map { if (it.id == personId) it.copy(name = trimmed, updatedAt = now) else it })
    }

    fun mergePeople(
        data: PeopleData,
        sourceId: String,
        targetId: String,
        now: Long = System.currentTimeMillis(),
        vaultScopeOf: (String) -> String? = { null },
    ): PeopleData {
        if (sourceId == targetId) return data
        val source = data.people.firstOrNull { it.id == sourceId } ?: return data
        val target = data.people.firstOrNull { it.id == targetId } ?: return data
        if (!canMergePeople(data, sourceId, targetId, vaultScopeOf)) return data
        val nextName = target.name.ifBlank { source.name }
        val faces = data.faces.map { if (it.personId == sourceId) it.copy(personId = targetId) else it }
        val people = data.people
            .filter { it.id != sourceId }
            .map { if (it.id == targetId) it.copy(name = nextName, hidden = false, updatedAt = now) else it }
        return pruneEmptyPeople(data.copy(faces = faces, people = people))
    }

    fun removeFaceFromPerson(
        data: PeopleData,
        faceId: String,
        now: Long = System.currentTimeMillis(),
        newPersonId: () -> String = { "person-${UUID.randomUUID()}" },
    ): PeopleData {
        val target = data.faces.firstOrNull { it.id == faceId } ?: return data
        val siblings = data.faces.filter { it.personId == target.personId }
        if (siblings.size <= 1) {
            return pruneEmptyPeople(data.copy(faces = data.faces.filter { it.id != faceId }))
        }
        val splitId = newPersonId()
        val faces = data.faces.map { if (it.id == faceId) it.copy(personId = splitId) else it }
        val people = data.people + PersonRecord(id = splitId, name = "", coverFaceId = faceId, updatedAt = now)
        return pruneEmptyPeople(data.copy(faces = faces, people = people))
    }

    fun toggleHidePerson(data: PeopleData, personId: String, now: Long = System.currentTimeMillis()): PeopleData =
        data.copy(people = data.people.map { if (it.id == personId) it.copy(hidden = !it.hidden, updatedAt = now) else it })

    fun visiblePeople(data: PeopleData, allowedVaults: Set<String>, includeHidden: Boolean = false): List<PersonSummary> {
        val facesByPerson = HashMap<String, MutableList<DetectedFace>>()
        for (f in data.faces) {
            if (f.vaultId !in allowedVaults) continue
            facesByPerson.getOrPut(f.personId) { mutableListOf() }.add(f)
        }
        val out = mutableListOf<PersonSummary>()
        for (p in data.people) {
            if (p.hidden && !includeHidden) continue
            val faces = facesByPerson[p.id] ?: continue
            if (faces.isEmpty()) continue
            val cover = faces.firstOrNull { it.id == p.coverFaceId } ?: faces[0]
            val photoIds = faces.map { it.photoId }.distinct()
            out.add(PersonSummary(p.id, p.name, p.hidden, cover.avatar, photoIds))
        }
        out.sortWith(
            compareByDescending<PersonSummary> { it.name.isNotBlank() }
                .thenByDescending { it.photoIds.size }
                .thenBy { it.name.lowercase() },
        )
        return out
    }

    fun peopleInPhoto(data: PeopleData, photoId: String, allowedVaults: Set<String>): List<Pair<DetectedFace, PersonRecord>> {
        val byId = data.people.associateBy { it.id }
        val out = mutableListOf<Pair<DetectedFace, PersonRecord>>()
        for (f in data.faces) {
            if (f.photoId != photoId || f.vaultId !in allowedVaults) continue
            byId[f.personId]?.let { out.add(f to it) }
        }
        return out
    }

    private val TOKEN_SPLIT = Regex("""[^\p{L}\p{N}]+""")

    private fun tokenize(text: String): List<String> =
        text.lowercase().split(TOKEN_SPLIT).filter { it.isNotEmpty() }

    fun photosMatchingPersonQuery(data: PeopleData, allowedVaults: Set<String>, query: String): Set<String> {
        val qTokens = tokenize(query)
        if (qTokens.isEmpty()) return emptySet()
        val out = HashSet<String>()
        for (p in visiblePeople(data, allowedVaults, includeHidden = true)) {
            if (p.name.isBlank()) continue
            val pTokens = tokenize(p.name)
            if (qTokens.all { q -> pTokens.any { it.startsWith(q) } }) {
                out.addAll(p.photoIds)
            }
        }
        return out
    }
}
