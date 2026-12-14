package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.zip.ZipEntry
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
                            jobj("type" to j("file"), "attrs" to jobj("id" to j("file-pdf"), "name" to j("pass (1).pdf"))),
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
        assertTrue("assets/pass (1).pdf" in files)
        val md = files["notes/Kyoto Trip.md"]!!.decodeToString()
        assertTrue(md.contains("![Torii](../assets/photo-abc.jpg)"))
        assertTrue(md.contains("[pass (1).pdf](../assets/pass%20%281%29.pdf)"))
    }

    @Test fun streamsMarkdownMediaZipWithEditedPhotosMimePreservationAndStoredMedia() = runBlocking {
        val card = Card(
            id = "note-edit", vaultId = "v1", updatedAt = 2000L, deleted = false, seq = 5L,
            payload = jobj(
                "type" to j("note"), "title" to j("Edited"), "tags" to jarr(emptyList()), "createdAt" to j(2000L),
                "content" to jobj(
                    "type" to j("doc"),
                    "content" to jarr(
                        listOf(
                            jobj("type" to j("photo"), "attrs" to jobj("id" to j("p-orig"), "edited" to j("p-edit"), "alt" to j("Shot"))),
                            jobj("type" to j("photo"), "attrs" to jobj("id" to j("p-dup"), "edited" to j("p-edit"), "alt" to j("Copy"))),
                            jobj("type" to j("file"), "attrs" to jobj("id" to j("f-voice"), "name" to j("voice"), "mime" to j("audio/mp4"))),
                        ),
                    ),
                ),
            ),
        )
        val fetched = mutableListOf<String>()
        val out = ByteArrayOutputStream()
        val stats = RichExport.writeMarkdownMediaZip(out, CardIndex(listOf(card)), listOf(card)) { ref ->
            fetched.add(ref.fetchId)
            when (ref.fetchId) {
                "p-edit" -> RichExport.AssetBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte()))
                "f-voice" -> RichExport.AssetBytes(byteArrayOf(1, 2, 3, 4), mime = "application/octet-stream", name = ref.name)
                else -> null
            }
        }
        assertEquals(listOf("p-edit", "f-voice"), fetched)
        assertEquals(1, stats.cardCount)
        assertEquals(2, stats.assetCount)

        val entries = mutableMapOf<String, Pair<Int, ByteArray>>()
        ZipInputStream(ByteArrayInputStream(out.toByteArray())).use { z ->
            var e = z.nextEntry
            while (e != null) {
                entries[e.name] = e.method to z.readBytes()
                e = z.nextEntry
            }
        }
        assertEquals(ZipEntry.STORED, entries["assets/p-orig.jpg"]?.first)
        assertEquals(ZipEntry.STORED, entries["assets/voice.m4a"]?.first)
        val md = entries["notes/Edited.md"]!!.second.decodeToString()
        assertTrue(md.contains("![Shot](../assets/p-orig.jpg)"))
        assertTrue(md.contains("![Copy](../assets/p-orig.jpg)"))
    }

    @Test fun exportsIcsSafelyWithTimeValidationCrlfDefenseAndCardLinkRedaction() {
        val cards = sampleCards()
        val index = CardIndex(cards)

        val ics = RichExport.todosToIcs(cards, calendarName = "My Tasks, Q4;\r\nPlan", includeDone = false, now = 1_700_000_000_000L)
        assertTrue(ics.contains("BEGIN:VCALENDAR"))
        assertTrue(ics.contains("X-WR-CALNAME:My Tasks\\, Q4\\;\\nPlan"))
        assertTrue(ics.contains("SUMMARY:Book train"))
        assertTrue(ics.contains("DTSTART:20261015T090000"))
        assertTrue(ics.contains("DTEND:20261015T100000"))
        assertFalse(ics.contains("Done item"))
        assertFalse(ics.contains("STATUS:COMPLETED"))

        // Invalid dueTime (including CRLF injection) falls back to all-day event; UID sanitizes whitespace/newlines; titleOf redacts locked links
        val trickyTodo = Card(
            id = "todo\r\ninject", vaultId = "v1", updatedAt = 3000L, deleted = false, seq = 6L,
            payload = jobj(
                "type" to j("todo"), "title" to j(""), "status" to j("open"),
                "due" to j("2026-10-18"), "dueTime" to j("09:00\r\nSUMMARY:Injected"), "tags" to jarr(emptyList()),
                "content" to jobj(
                    "type" to j("doc"),
                    "content" to jarr(
                        listOf(
                            jobj(
                                "type" to j("paragraph"),
                                "content" to jarr(
                                    listOf(
                                        jobj("type" to j("text"), "text" to j("Review ")),
                                        jobj("type" to j("cardLink"), "attrs" to jobj("id" to j("locked-id"), "label" to j("Secret Title"))),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
                "createdAt" to j(3000L),
            ),
        )
        val safeIcs = RichExport.todosToIcs(
            listOf(trickyTodo),
            now = 1_700_000_000_000L,
            titleOf = Doc.TitleOf { id, fb -> if (id == "locked-id") "Locked" else fb },
        )
        assertTrue(safeIcs.contains("UID:todo-inject@notes-app"))
        assertTrue(safeIcs.contains("DTSTART;VALUE=DATE:20261018"))
        assertFalse(safeIcs.contains("SUMMARY:Injected"))
        assertTrue(safeIcs.contains("SUMMARY:Review Locked"))
        assertFalse(safeIcs.contains("Secret Title"))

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
        for (line in emojiIcs.trimEnd().split("\r\n")) {
            assertTrue(line.toByteArray(Charsets.UTF_8).size <= 75)
        }

        val html = RichExport.cardsToPrintableHtml(index, cards, title = "Japan <2026>")
        assertTrue(html.contains("<title>Japan &lt;2026&gt;</title>"))
        assertTrue(html.contains("Kyoto Trip"))
        assertTrue(html.contains("#Travel"))
    }
}
