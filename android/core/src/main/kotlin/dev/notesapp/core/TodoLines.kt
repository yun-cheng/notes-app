package dev.notesapp.core

import kotlinx.serialization.json.JsonElement

/**
 * Todos in the journal's writing box, as the web's box has checkboxes: a line starting with ☐ (or ☑, done) is a todo,
 * as in the entry editor's text. `[] ` or `TODO ` typed at the start of a line becomes one, Return goes on to the next,
 * and Return or Backspace on an empty one takes it away. The Apple apps' `TodoLines`.
 */
object TodoLines {
    const val BOX = "☐ "
    private fun boxed(line: CharSequence) = line.startsWith("☐ ") || line.startsWith("☑ ")
    private fun lines(text: String) = text.split("\n")
    private fun lineStart(text: String, at: Int) = text.lastIndexOf('\n', (at - 1).coerceAtLeast(-1)).let { if (at == 0) 0 else it + 1 }

    /** Whether there's nothing in it but empty boxes. */
    fun isBlank(text: String) = lines(text).all { (if (boxed(it)) it.drop(2) else it).isBlank() }

    /** Whether the line at a place in the text is a todo. */
    fun isTodo(text: String, at: Int) = boxed(text.substring(lineStart(text, at)))

    /** Makes the line at a place in the text a todo, or no longer one. */
    fun toggled(text: String, at: Int): String {
        val start = lineStart(text, at)
        val rest = text.substring(start)
        return text.substring(0, start) + if (boxed(rest)) rest.drop(2) else BOX + rest
    }

    /**
     * The text with one key's change to it carried on, or null when there's nothing to add. What follows the cursor is
     * left as it was. Only for a key: pasted text stays as pasted.
     */
    fun typed(old: String, new: String): String? {
        if (kotlin.math.abs(new.length - old.length) != 1) return null
        var at = 0
        while (at < minOf(old.length, new.length) && old[at] == new[at]) at++
        val same = if (new.length > old.length) new.substring(at + 1) == old.substring(at) else old.substring(at + 1) == new.substring(at)
        if (!same) return null
        val start = new.lastIndexOf('\n', at - 1).let { if (at == 0) 0 else it + 1 }
        val line = new.substring(start, at)
        fun with(head: String, after: Int) = new.substring(0, start) + head + new.substring(after)
        if (new.length < old.length) {
            // The box's space gone: the box goes with it.
            return if (old[at] == ' ' && (line == "☐" || line == "☑")) with("", at) else null
        }
        if (new[at] == ' ') return when (line) {
            "[]", "[ ]", "TODO" -> with(BOX, at + 1)
            "[x]", "[X]" -> with("☑ ", at + 1)
            else -> null
        }
        if (new[at] != '\n' || !boxed(line)) return null
        return if (line.drop(2).isBlank()) with("", at + 1) else with(line + "\n" + BOX, at + 1)
    }

    /** The text as `EntryParser` reads it, its boxes as typed ones. */
    fun marks(text: String) = lines(text).joinToString("\n") { if (boxed(it)) (if (it.startsWith("☑")) "[x] " else "[] ") + it.drop(2) else it }

    /** Whether the words start with a todo, typed or a box. */
    fun startsTodo(words: String) = listOf("☐", "☑", "[]", "[ ]", "[x]", "[X]").any { words.startsWith(it) } || todoWord.containsMatchIn(words)

    private val todoWord = Regex("""^TODO\s""")

    /** The text as the web's box keeps it, a document with its todos as checkboxes. */
    fun doc(text: String): JsonElement {
        val blocks = mutableListOf<JsonElement>()
        val items = mutableListOf<JsonElement>()
        val words = mutableListOf<String>()
        fun flush() {
            if (items.isNotEmpty()) { blocks.add(jobj("type" to j("taskList"), "content" to jarr(items.toList()))); items.clear() }
            if (words.isNotEmpty()) { blocks.addAll(Doc.fromText(words.joinToString("\n"))["content"].arr ?: emptyList()); words.clear() }
        }
        for (line in lines(text)) {
            if (boxed(line)) {
                if (words.isNotEmpty()) flush()
                val rest = line.drop(2)
                val para = if (rest.isEmpty()) jobj("type" to j("paragraph")) else jobj("type" to j("paragraph"), "content" to jarr(Doc.inlineWithLinks(rest)))
                items.add(jobj("type" to j("taskItem"), "attrs" to jobj("checked" to j(line.startsWith("☑"))), "content" to jarr(listOf(para))))
            } else {
                if (items.isNotEmpty()) flush()
                words.add(line)
            }
        }
        flush()
        return jobj("type" to j("doc"), "content" to jarr(blocks))
    }
}
