package dev.notesapp.core

import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CardLinksAndPhotoCropTest {
    @Test
    fun resolveCardLinksReplacesWikiLinksAndSkipsCode() {
        val doc = jobj(
            "type" to j("doc"),
            "content" to jarr(
                listOf(
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(
                            listOf(
                                jobj("type" to j("text"), "text" to j("See [[Project Plan]] and [[Unknown]] and ")),
                                jobj(
                                    "type" to j("text"),
                                    "text" to j("[[Project Plan]]"),
                                    "marks" to jarr(listOf(jobj("type" to j("code")))),
                                ),
                            ),
                        ),
                    ),
                    jobj(
                        "type" to j("codeBlock"),
                        "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("[[Project Plan]]")))),
                    ),
                ),
            ),
        )
        val resolved = Doc.resolveCardLinks(doc) { title ->
            if (title.equals("Project Plan", ignoreCase = true)) "card-1" to "Project Plan" else null
        }
        assertEquals(listOf("card-1"), Doc.linkedCardIds(resolved))
        val plain = Doc.plainText(resolved)
        assertTrue(plain.contains("See Project Plan and [[Unknown]]"))
        // Inline code and code block must keep literal `[[Project Plan]]`.
        val codeBlockText = Doc.inlineText(resolved["content"].arr!![1])
        assertEquals("[[Project Plan]]", codeBlockText)
    }

    @Test
    fun inlineTextMarksCardLinksOnlyWhenRequested() {
        val doc = jobj(
            "type" to j("doc"),
            "content" to jarr(
                listOf(
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(
                            listOf(
                                jobj("type" to j("text"), "text" to j("Open ")),
                                jobj("type" to j("cardLink"), "attrs" to jobj("id" to j("c42"), "label" to j("Old"))),
                            ),
                        ),
                    ),
                ),
            ),
        )
        val titleOf = Doc.TitleOf { id, label -> if (id == "c42") "Live Title" else label }
        assertEquals("Open Live Title", Doc.inlineText(doc, titleOf, markCards = false))
        assertEquals(
            "Open ${Doc.CARD_OPEN}c42${Doc.CARD_SEP}Live Title${Doc.CARD_CLOSE}",
            Doc.inlineText(doc, titleOf, markCards = true),
        )
    }

    @Test
    fun photoCropDragMoveAndFreeCorner() {
        val start = PhotoCrop(0.2, 0.2, 0.5, 0.5)
        val moved = start.drag(CropHandle.move, 0.4, -0.5, orientedAspect = 4.0 / 3.0)
        assertEquals(0.5, moved.x, 1e-6)
        assertEquals(0.0, moved.y, 1e-6)
        assertEquals(0.5, moved.w, 1e-6)
        assertEquals(0.5, moved.h, 1e-6)

        val resized = start.drag(CropHandle.se, -0.1, 0.2, orientedAspect = 1.0)
        assertEquals(0.2, resized.x, 1e-6)
        assertEquals(0.2, resized.y, 1e-6)
        assertEquals(0.4, resized.w, 1e-6)
        assertEquals(0.7, resized.h, 1e-6)

        // Clamped to minimum crop size when dragging past opposite corner.
        val tiny = start.drag(CropHandle.nw, 0.9, 0.9, orientedAspect = 1.0)
        assertTrue(tiny.w >= 0.079)
        assertTrue(tiny.h >= 0.079)
        assertNotNull(tiny.normalized())
    }

    @Test
    fun photoCropDragMaintainsLockedAspectInsideBounds() {
        val orientedAspect = 4.0 / 3.0
        val lockedSquare = 1.0
        val start = PhotoCrop.forAspect(orientedAspect, lockedSquare)
        for ((handle, dx, dy) in listOf(
            Triple(CropHandle.se, -0.2, -0.2),
            Triple(CropHandle.nw, 0.15, 0.15),
            Triple(CropHandle.ne, -0.1, 0.1),
            Triple(CropHandle.sw, 0.1, -0.1),
        )) {
            val dragged = start.drag(handle, dx, dy, orientedAspect = orientedAspect, lockedAspect = lockedSquare)
            val actualAspect = (dragged.w * orientedAspect) / dragged.h
            assertTrue(abs(actualAspect - lockedSquare) < 0.01, "Expected 1:1 aspect for $handle, got $actualAspect")
            assertTrue(dragged.x >= -1e-6 && dragged.y >= -1e-6 && dragged.x + dragged.w <= 1.0001 && dragged.y + dragged.h <= 1.0001)
        }
        assertNull(PhotoCrop.FULL.normalized())
    }

    @Test
    fun resolveCardLinksPreservesSurroundingMarks() {
        val bold = jarr(listOf(jobj("type" to j("bold"))))
        val doc = jobj(
            "type" to j("doc"),
            "content" to jarr(
                listOf(
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(
                            listOf(jobj("type" to j("text"), "text" to j("Read [[Spec]] now"), "marks" to bold)),
                        ),
                    ),
                ),
            ),
        )
        val resolved = Doc.resolveCardLinks(doc) { if (it == "Spec") "c-spec" to "Spec" else null }
        val nodes = resolved["content"].arr!![0]["content"].arr!!
        assertEquals(3, nodes.size)
        assertEquals("bold", nodes[0]["marks"].arr!![0]["type"].str)
        assertEquals("cardLink", nodes[1]["type"].str)
        assertEquals("bold", nodes[2]["marks"].arr!![0]["type"].str)
    }
}
