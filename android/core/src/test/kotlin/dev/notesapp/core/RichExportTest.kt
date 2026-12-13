package dev.notesapp.core

import java.io.ByteArrayInputStream
import java.util.zip.ZipInputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RichExportTest {
    private fun sampleCards(): List<Card> = listOf(
        Card(
            id = "tag-1", vaultId = "v1", updatedAt = 1000L, deleted = false, seq = 1L,
            payload = jobj("type" to j("tag"), "title" to j("Travel"), "pinned" to j(false), "tags" to jarr(emptyList()), "content" to Doc.empty, "createdAt" to j(1000L)),
        ),
        Card(
            id = "note-1", vaultId = "v1", updatedAt = 2000L, deleted = false, seq = 2L,
            payload = jobj(
                "type" to j("note"), "title" to j("Kyoto Trip"), "tags" to jstrings(listOf("tag-1")), "createdAt" to j(2000L),
                "content" to jobj(
                    "type" to j("doc"),
                    "content" to jarr(
                        listOf(
                            jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("Fushimi Inari"))))),
                            jobj("type" to j("photo"), "attrs" to jobj("id" to j("photo-abc"), "alt" to j("Torii"))),
                            jobj("type" to j("file"), "attrs" to jobj("id" to j("file-pdf"), "name" to j("pass.pdf"))),
                        ),
                    ),
                ),
            ),
        ),
        Card(
            id = "todo-1", vaultId = "v1", updatedAt = 3000L, deleted = false, seq = 3L,
            payload = jobj(
                "type" to j("todo"), "title" to j("Book train"), "status" to j("open"),
                "due" to j("2026-10-15"), "dueTime" to j("09:00"), "tags" to jstrings(listOf("tag-1")),
                "content" to Doc.fromText("Window seat"), "createdAt" to j(3000L),
            ),
        ),
        Card(
            id = "todo-done", vaultId = "v1", updatedAt = 3000L, deleted = false, seq = 4L,
            payload = jobj(
                "type" to j("todo"), "title" to j("Done item"), "status" to j("done"),
                "due" to j("2026-10-14"), "tags" to jarr(emptyList()),
                "content" to Doc.empty, "createdAt" to j(3000L),
            ),
        ),
    )

    @Test fun exportsMarkdownWithMediaZipAndRewritesLinks() {
        val cards = sampleCards()
        val index = CardIndex(cards)
        val jpegMagic = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())
        val res = RichExport.markdownMediaZip(index, cards) { id, name ->
            when (id) {
                // Omit explicit mime to verify JPEG magic-byte sniffing produces .jpg instead of .bin
                "photo-abc" -> RichExport.AssetBytes(jpegMagic, name = name)
                "file-pdf" -> RichExport.AssetBytes(byteArrayOf(4, 5), "application/pdf", name)
                else -> null
            }
        }
        assertEquals(4, res.cardCount)
        assertEquals(2, res.assetCount)
        val files = mutableMapOf<String, ByteArray>()
        ZipInputStream(ByteArrayInputStream(res.zipBytes)).use { z ->
            var e = z.nextEntry
            while (e != null) {
                files[e.name] = z.readBytes()
                e = z.nextEntry
            }
        }
        assertTrue("notes/Kyoto Trip.md" in files)
        assertTrue("assets/photo-abc.jpg" in files)
        assertTrue("assets/pass.pdf" in files)
        val md = files["notes/Kyoto Trip.md"]!!.decodeToString()
        assertTrue(md.contains("![Torii](../assets/photo-abc.jpg)"))
        assertTrue(md.contains("[pass.pdf](../assets/pass.pdf)"))
    }

    @Test fun exportsIcsAndPrintableHtml() {
        val cards = sampleCards()
        val index = CardIndex(cards)

        val ics = RichExport.todosToIcs(cards, calendarName = "My Tasks", includeDone = false, now = 1_700_000_000_000L)
        assertTrue(ics.contains("BEGIN:VCALENDAR"))
        assertTrue(ics.contains("SUMMARY:Book train"))
        assertTrue(ics.contains("DTSTART:20261015T090000"))
        assertTrue(ics.contains("DTEND:20261015T100000"))
        assertFalse(ics.contains("Done item"))
        assertFalse(ics.contains("STATUS:COMPLETED"))

        // Long emoji summary folds cleanly without splitting surrogate pairs (no U+FFFD replacement chars)
        val emojiCard = Card(
            id = "todo-emoji", vaultId = "v1", updatedAt = 3000L, deleted = false, seq = 5L,
            payload = jobj(
                "type" to j("todo"), "title" to j("🚀".repeat(30)), "status" to j("open"),
                "due" to j("2026-10-16"), "tags" to jarr(emptyList()),
                "content" to Doc.empty, "createdAt" to j(3000L),
            ),
        )
        val emojiIcs = RichExport.todosToIcs(listOf(emojiCard), now = 1_700_000_000_000L)
        assertFalse(emojiIcs.contains('\uFFFD'))
        assertTrue(emojiIcs.contains("STATUS:CONFIRMED"))

        val html = RichExport.cardsToPrintableHtml(index, cards, title = "Japan <2026>")
        assertTrue(html.contains("<title>Japan &lt;2026&gt;</title>"))
        assertTrue(html.contains("Kyoto Trip"))
        assertTrue(html.contains("#Travel"))
    }
}
