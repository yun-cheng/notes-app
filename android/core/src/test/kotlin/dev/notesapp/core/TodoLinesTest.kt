package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The Apple apps' `TodoLinesTests`, run against the Kotlin port. */
class TodoLinesTest {
    @Test fun typedMarksBecomeBoxes() {
        assertEquals("☐ ", TodoLines.typed("[]", "[] "))
        assertEquals("☐ ", TodoLines.typed("[ ]", "[ ] "))
        assertEquals("a\n☑ b", TodoLines.typed("a\n[x]b", "a\n[x] b"))
        assertEquals("☑ ", TodoLines.typed("[X]", "[X] "))
        assertEquals("☐ ", TodoLines.typed("TODO", "TODO "))
        assertNull(TodoLines.typed("see []", "see [] "))
        // Pasted, not typed.
        assertNull(TodoLines.typed("", "[] milk"))
        // Letters put in by an input method, or the text sent.
        assertNull(TodoLines.typed("☐ milk", ""))
    }

    @Test fun returnGoesOnAndEnds() {
        assertEquals("☐ milk\n☐ ", TodoLines.typed("☐ milk", "☐ milk\n"))
        assertEquals("☐ milk\n☐ eggs", TodoLines.typed("☐ milkeggs", "☐ milk\neggs"))
        assertEquals("☐ milk\n", TodoLines.typed("☐ milk\n☐ ", "☐ milk\n☐ \n"))
        assertNull(TodoLines.typed("milk", "milk\n"))
    }

    @Test fun backspaceTakesTheBox() {
        assertEquals("", TodoLines.typed("☐ ", "☐"))
        assertEquals("a\nb", TodoLines.typed("a\n☐ b", "a\n☐b"))
        assertNull(TodoLines.typed("☐ a b", "☐ ab"))
    }

    @Test fun togglesTheLine() {
        assertEquals("a\n☐ b", TodoLines.toggled("a\nb", 3))
        assertEquals("a", TodoLines.toggled("☐ a", 3))
        assertEquals("☐ ", TodoLines.toggled("", 0))
        assertTrue(TodoLines.isTodo("a\n☐ b", 5))
        assertFalse(TodoLines.isTodo("☐ a\nb", 5))
        assertTrue(TodoLines.isTodo("☐ a\nb", 1))
    }

    @Test fun readsAsTodos() {
        assertTrue(TodoLines.isBlank("☐ \n☐ ") && TodoLines.isBlank(" ") && !TodoLines.isBlank("☐ a"))
        val entries = EntryParser.parseEntries(TodoLines.marks("note\n☐ milk #shop\n☑ eggs"), "2026-12-08")
        assertEquals(listOf(Entry.Kind.note, Entry.Kind.todo, Entry.Kind.todo), entries.map { it.kind })
        assertEquals(listOf("", "milk", "eggs"), entries.map { it.title })
        for (line in listOf("☐ a", "☑ a", "[] a", "[ ] a", "[x] a", "[X] a", "TODO buy")) assertTrue(TodoLines.startsTodo(line), line)
        for (line in listOf("TODO", "TODOlist", "todo buy", "plain")) assertFalse(TodoLines.startsTodo(line), line)
    }

    @Test fun draftsKeepTheirCheckboxes() {
        val doc = TodoLines.doc("note\n☐ milk\n☑ eggs")
        assertEquals(listOf("paragraph", "taskList"), doc["content"].arr?.map { it["type"].str })
        assertEquals("note\n☐ milk\n☑ eggs", Doc.previewLines(doc).joinToString("\n"))
        assertEquals(listOf(Entry.Kind.note, Entry.Kind.todo, Entry.Kind.todo), EntryParser.entries(doc, "2026-12-08").map { it.kind })
    }
}
