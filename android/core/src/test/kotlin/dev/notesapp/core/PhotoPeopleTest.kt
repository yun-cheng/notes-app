package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue

class PhotoPeopleTest {
    private fun vec(seed: Float): String {
        val a = FloatArray(128) { i -> if (i == 0) seed else if (i == 1) 1f - seed else 0f }
        return PhotoPeople.encodeDescriptor(a)
    }

    private fun unit2d(x: Float, y: Float): String {
        val a = FloatArray(128)
        a[0] = x
        a[1] = y
        return PhotoPeople.encodeDescriptor(a)
    }

    @Test fun clustersSimilarFacesAndKeepsSamePhotoFacesApart() {
        var seq = 0
        val nextId = { "p-${++seq}" }
        val f1 = NewDetectedFace("f1", "ph1", "v1", FaceBox(0.1f, 0.1f, 0.2f, 0.2f), vec(0.9f), "av1")
        // Same photo, identical vector — must NOT collapse onto same person.
        val f2 = NewDetectedFace("f2", "ph1", "v1", FaceBox(0.5f, 0.1f, 0.2f, 0.2f), vec(0.9f), "av2")
        // Second photo, close to f1 — clusters with p-1.
        val f3 = NewDetectedFace("f3", "ph2", "v1", FaceBox(0.2f, 0.2f, 0.2f, 0.2f), vec(0.88f), "av3")
        // Locked vault photo.
        val f4 = NewDetectedFace("f4", "ph3", "v-locked", FaceBox(0.2f, 0.2f, 0.2f, 0.2f), vec(0.89f), "av4")

        var data = PhotoPeople.assignFacesToPeople(PhotoPeople.EMPTY, listOf(f1, f2, f3, f4), listOf("ph1", "ph2", "ph3"), now = 100L, newPersonId = nextId)
        assertEquals(2, data.people.size)
        assertEquals(2, data.faces.count { it.personId == "p-1" && it.vaultId == "v1" })

        // Locked vaults are strictly excluded from visiblePeople and peopleInPhoto.
        val visible = PhotoPeople.visiblePeople(data, setOf("v1"))
        assertEquals(2, visible.size)
        assertEquals(listOf("ph1", "ph2"), visible.first { it.id == "p-1" }.photoIds)

        // Rename, search, merge, detach, hide.
        data = PhotoPeople.renamePerson(data, "p-1", "Alice Park", now = 200L)
        assertEquals(setOf("ph1", "ph2"), PhotoPeople.photosMatchingPersonQuery(data, setOf("v1"), "ali"))
        data = PhotoPeople.removeFaceFromPerson(data, "f3", now = 300L, newPersonId = nextId)
        assertEquals(3, data.people.size)
        data = PhotoPeople.mergePeople(data, "p-3", "p-1", now = 400L)
        assertEquals(2, data.people.size)
        data = PhotoPeople.toggleHidePerson(data, "p-2", now = 500L)
        assertEquals(1, PhotoPeople.visiblePeople(data, setOf("v1")).size)
        assertTrue(PhotoPeople.peopleInPhoto(data, "ph2", setOf("v1")).any { it.second.name == "Alice Park" })
    }

    @Test fun facelessSkipAndIncrementalCentroids() {
        var seq = 0
        val nextId = { "p-${++seq}" }
        // Face-less photo is recorded in scanned without allocating people/faces; repeating is a no-op.
        val afterEmpty = PhotoPeople.assignFacesToPeople(PhotoPeople.EMPTY, emptyList(), listOf("ph-empty"), now = 10L, newPersonId = nextId)
        assertEquals(listOf("ph-empty"), afterEmpty.scanned)
        assertTrue(afterEmpty.people.isEmpty() && afterEmpty.faces.isEmpty())
        assertSame(afterEmpty, PhotoPeople.assignFacesToPeople(afterEmpty, emptyList(), listOf("ph-empty"), now = 20L, newPersonId = nextId))

        // Incremental centroid shifts as faces join: f1=[1,0], f2=[0.85,0.527] (~31.8°), f3=[0.68,0.733] (~47.2°).
        // f3 is below threshold vs f1 alone (cos 0.68 < 0.82), but above threshold vs normalized mean(f1, f2) (~cos 0.90 >= 0.82).
        val f1 = NewDetectedFace("f1", "ph1", "v1", FaceBox(0f, 0f, 0.2f, 0.2f), unit2d(1f, 0f), "a1")
        val f2 = NewDetectedFace("f2", "ph2", "v1", FaceBox(0f, 0f, 0.2f, 0.2f), unit2d(0.85f, 0.527f), "a2")
        val f3 = NewDetectedFace("f3", "ph3", "v1", FaceBox(0f, 0f, 0.2f, 0.2f), unit2d(0.68f, 0.733f), "a3")
        val clustered = PhotoPeople.assignFacesToPeople(afterEmpty, listOf(f1, f2, f3), listOf("ph1", "ph2", "ph3"), now = 30L, newPersonId = nextId, threshold = 0.82f)
        assertEquals(1, clustered.people.size)
        assertEquals(3, clustered.faces.size)

        // Re-scanning a faced photo with no faces removes its faces and prunes now-empty people.
        val pruned = PhotoPeople.assignFacesToPeople(clustered, emptyList(), listOf("ph1", "ph2", "ph3"), now = 40L, newPersonId = nextId)
        assertTrue(pruned.faces.isEmpty() && pruned.people.isEmpty())
    }
}
