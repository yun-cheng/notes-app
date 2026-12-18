package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import java.io.File
import java.time.DayOfWeek
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Runs the shared cross-platform golden vectors in `spec/vectors/` against Android `:core`
 * so Kotlin, Swift, and Web domain rules cannot silently drift apart.
 */
class SpecVectorsTest {
    private fun loadVector(name: String): JsonElement {
        // Walk up from Gradle's working directory (`<repo>/android/core` or `<repo>/android`) to find `<repo>/spec/vectors/`.
        val start = File(System.getProperty("user.dir")).canonicalFile
        val file = generateSequence(start) { it.parentFile }
            .firstNotNullOfOrNull { File(it, "spec/vectors/$name").takeIf(File::isFile) }
            ?: error("Could not find spec/vectors/$name above $start")
        val rawText = file.readText()
        return runCatching { json.parseToJsonElement(rawText) }
            .getOrElse { e -> throw IllegalStateException("Invalid JSON in $file: ${e.message}", e) }
    }

    private fun requireArray(root: JsonElement, key: String): List<JsonElement> {
        val items = assertNotNull(root[key].arr, "Missing array '$key'")
        assertTrue(items.isNotEmpty(), "Empty vector array '$key'")
        return items
    }

    private fun requireStr(obj: JsonElement, key: String, context: String): String {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        return assertNotNull(elem.str, "Expected string for '$key' in $context, got $elem")
    }

    private fun optionalStr(obj: JsonElement, key: String, context: String): String? {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        if (elem is JsonNull) return null
        return assertNotNull(elem.str, "Expected string or null for '$key' in $context, got $elem")
    }

    private fun requireBool(obj: JsonElement, key: String, context: String): Boolean {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        return assertNotNull(elem.bool, "Expected boolean for '$key' in $context, got $elem")
    }

    private fun requireInt(obj: JsonElement, key: String, context: String): Int {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        val value = assertNotNull(elem.long, "Expected integer for '$key' in $context, got $elem")
        return Math.toIntExact(value)
    }

    private fun requireRepeat(elem: JsonElement?, context: String): Repeat {
        val node = assertNotNull(elem, "Missing repeat in $context")
        val unitName = requireStr(node, "unit", context)
        val unit = assertNotNull(Repeat.Unit.entries.firstOrNull { it.name == unitName }, "Unknown repeat unit '$unitName' in $context")
        val every = requireInt(node, "every", context)
        assertTrue(every >= 1, "Repeat.every must be >= 1 in $context, got $every")
        return Repeat(unit, every)
    }

    private fun optionalRepeat(obj: JsonElement, key: String, context: String): Repeat? {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        return if (elem is JsonNull) null else requireRepeat(elem, context)
    }

    private fun jsWeekdayToDayOfWeek(jsDay: Int): DayOfWeek = when (jsDay) {
        0 -> DayOfWeek.SUNDAY
        1 -> DayOfWeek.MONDAY
        2 -> DayOfWeek.TUESDAY
        3 -> DayOfWeek.WEDNESDAY
        4 -> DayOfWeek.THURSDAY
        5 -> DayOfWeek.FRIDAY
        6 -> DayOfWeek.SATURDAY
        else -> error("Invalid JS weekStart value: $jsDay")
    }

    @Test
    fun matchesDatesVectors() {
        val v = loadVector("dates.json")
        for (c in requireArray(v, "isDateKey")) {
            val input = requireStr(c, "input", "isDateKey")
            assertEquals(requireBool(c, "expected", "isDateKey($input)"), DateKey.isKey(input), "isDateKey($input)")
        }
        for (c in requireArray(v, "addDays")) {
            val from = requireStr(c, "from", "addDays")
            val days = requireInt(c, "days", "addDays($from)")
            assertEquals(requireStr(c, "expected", "addDays($from, $days)"), DateKey.adding(days, from), "addDays($from, $days)")
        }
        for (c in requireArray(v, "daysBetween")) {
            val from = requireStr(c, "from", "daysBetween")
            val to = requireStr(c, "to", "daysBetween($from)")
            assertEquals(requireInt(c, "expected", "daysBetween($from, $to)"), DateKey.daysBetween(from, to), "daysBetween($from, $to)")
        }
        for (c in requireArray(v, "addMonths")) {
            val month = requireStr(c, "month", "addMonths")
            val delta = requireInt(c, "delta", "addMonths($month)")
            assertEquals(requireStr(c, "expected", "addMonths($month, $delta)"), DateKey.addMonths(month, delta), "addMonths($month, $delta)")
        }
        for (c in requireArray(v, "monthGrid")) {
            val month = requireStr(c, "month", "monthGrid")
            val weekStart = requireInt(c, "weekStart", "monthGrid($month)")
            val ctx = "monthGrid($month, $weekStart)"
            val grid = DateKey.monthGrid(month, jsWeekdayToDayOfWeek(weekStart))
            assertEquals(requireInt(c, "length", ctx), grid.size, "$ctx: length")
            assertEquals(requireStr(c, "first", ctx), grid.first(), "$ctx: first")
            assertEquals(requireStr(c, "last", ctx), grid.last(), "$ctx: last")
        }
        for (c in requireArray(v, "parseTime")) {
            val input = requireStr(c, "input", "parseTime")
            assertEquals(optionalStr(c, "expected", "parseTime($input)"), TimeKey.parse(input), "parseTime($input)")
        }
        for (c in requireArray(v, "parseRepeat")) {
            val input = requireStr(c, "input", "parseRepeat")
            assertEquals(optionalRepeat(c, "expected", "parseRepeat($input)"), parseRepeat(input), "parseRepeat($input)")
        }
        for (c in requireArray(v, "nextDue")) {
            val due = optionalStr(c, "due", "nextDue")
            val today = requireStr(c, "today", "nextDue($due)")
            val ctx = "nextDue($due, $today)"
            val rep = requireRepeat(c["repeat"], ctx)
            assertEquals(requireStr(c, "expected", ctx), rep.nextDue(due, today), ctx)
        }
    }

    @Test
    fun matchesEntryParserVectors() {
        val v = loadVector("entry-parser.json")
        val today = requireStr(v, "today", "entry-parser.json")
        for (c in requireArray(v, "parseDue")) {
            val word = requireStr(c, "word", "parseDue")
            assertEquals(optionalStr(c, "expected", "parseDue($word)"), EntryParser.parseDue(word, today), "parseDue($word)")
        }
        for (c in requireArray(v, "parseEntry")) {
            val name = requireStr(c, "name", "parseEntry")
            val input = requireStr(c, "input", name)
            val parsed = EntryParser.parseEntry(input, today)
            val expected = assertNotNull(c["expected"], "Missing 'expected' in $name")
            if (expected is JsonNull) {
                assertNull(parsed, name)
                continue
            }
            val entry = assertNotNull(parsed, name)
            assertEquals(requireStr(expected, "kind", name), entry.kind.name, "$name: kind")
            assertEquals(requireBool(expected, "diary", name), entry.diary, "$name: diary")
            assertEquals(requireStr(expected, "title", name), entry.title, "$name: title")
            assertEquals(requireBool(expected, "done", name), entry.done, "$name: done")
            assertEquals(optionalStr(expected, "due", name), entry.due, "$name: due")
            assertEquals(optionalStr(expected, "dueTime", name), entry.dueTime, "$name: dueTime")
            assertEquals(optionalRepeat(expected, "repeat", name), entry.repeat, "$name: repeat")
            val expectedTags = assertNotNull(expected["tags"].arr, "Missing 'tags' in $name")
                .map { assertNotNull(it.str, "Non-string tag in $name: $it") }
            assertEquals(expectedTags, entry.tags, "$name: tags")
            assertEquals(requireStr(expected, "plainText", name), Doc.plainText(entry.content), "$name: plainText")
        }
    }

    @Test
    fun matchesMarkdownVectors() {
        val v = loadVector("markdown.json")
        val titles = assertNotNull(v["titles"].obj, "Missing 'titles' in markdown.json")
            .mapValues { (k, valEl) -> assertNotNull(valEl.str, "Non-string title for '$k'") }
        val resolver = Doc.TitleOf { id, fallback -> titles[id] ?: fallback }
        for (c in requireArray(v, "cases")) {
            val name = requireStr(c, "name", "markdown case")
            val doc = assertNotNull(c["doc"].obj, "Expected object 'doc' in $name")
            assertEquals(requireStr(c, "markdown", name), Markdown.from(doc, resolver), "$name (markdown)")
            assertEquals(requireStr(c, "plain", name), Markdown.plain(doc, resolver), "$name (plain)")
        }
    }
}
