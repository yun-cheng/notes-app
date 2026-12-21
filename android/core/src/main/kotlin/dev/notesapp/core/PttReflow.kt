package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Display-time unwrapping of legacy 80-column PTT BBS hard line breaks, matching Web's `src/domain/pttReflow.ts`.
 * Preserves ANSI art, tabular layouts, quotes, lists, key-value metadata, headings, URLs, and inline images.
 */
object PttReflow {
    private val LEADING_ASCII_TOKEN_RE = Regex("^[A-Za-z0-9_./+-]+")
    private val CLOSING_CJK_PUNCT_RE = Regex("^[，。、！？；：）」』】》]")
    private val ART_CHARS_RE = Regex("[\\u2500-\\u259f◢◣◤◥]")
    private val TABULAR_ROW_RE = Regex("(?:\\S(?:[ ]{3,}|\\t|\\u3000{2,})\\S|\\|[^|\\n]+\\|)")
    private val ENDS_WITH_URL_RE = Regex("https?://\\S+$", RegexOption.IGNORE_CASE)
    private val STARTS_WITH_URL_RE = Regex("^https?://", RegexOption.IGNORE_CASE)
    private val BARE_URL_RE = Regex("https?://[^\\s<>\"'\\]）」。，、]+", RegexOption.IGNORE_CASE)
    private val PTT_META_OR_DIVIDER_RE = Regex(
        "^(?:※\\s*|Sent from |(?:--|([-=─═*_~～])\\1{2,})\\s*$|(?:作者|看板|標題|時間)\\s*[:：])",
        RegexOption.IGNORE_CASE,
    )
    private val NEXT_INDENT_RE = Regex("^(?:\\u3000|[ ]{2,}|\\t)")
    private val NEXT_LIST_RE = Regex(
        "^(?:\\d{1,3}(?:\\.(?!\\d)\\s*|[、)）]\\s*)|[（(]\\d{1,3}[）)]\\s*|[①-⑳]\\s*|[一二三四五六七八九十]+[、.．]\\s*|[-*+]\\s+|[•・·●◆■□★☆◎▲▼▶※→⇒>]\\s*|:(?:\\s|$))",
    )
    private val NEXT_LABEL_RE = Regex(
        "^(?:(?:Q|A)\\d*|PS|P\\.S\\.|備註|補充|更新|原文|來源|連結|心得|結論|總結|重點|附註|註|媒體來源|記者署名|完整新聞標題|完整新聞內文|完整新聞連結)\\s*[:：]",
        RegexOption.IGNORE_CASE,
    )
    private val SHORT_KV_RE = Regex("^(?:([^\\s:：]{1,10})：|([^\\s:：]{1,14}):(?:\\s|$))")
    private val SECTION_BRACKET_START_RE = Regex("^【[^】]{1,24}】")
    private val SECTION_BRACKET_ONLY_RE = Regex("^【[^】]{1,24}】$")
    private val TRAILING_COLON_RE = Regex("[:：]$")
    private val SENTENCE_END_RE = Regex("[。！？!?…][」』）】》\"']?$")
    private val CONT_PUNCT_RE = Regex("[，、；,]$")
    private val ASCII_PREV_END_RE = Regex("[A-Za-z0-9,.;:)\\]]$")
    private val ASCII_NEXT_START_RE = Regex("^[A-Za-z0-9(\\[]")
    private val TRAILING_SPACE_RE = Regex("[ \\t]+$")
    private val ENDS_ASCII_ALNUM_RE = Regex("[A-Za-z0-9]$")
    private val STARTS_ASCII_ALNUM_RE = Regex("^[A-Za-z0-9]")
    private val ENDS_NON_ASCII_RE = Regex("[^\\x00-\\x7f]$")
    private val STARTS_NON_ASCII_RE = Regex("^[^\\x00-\\x7f]")

    /** BBS display width: ASCII (`<= 0x7f`) = 1 col, CJK/wide/emoji (`> 0x7f`) = 2 cols. */
    fun displayWidth(text: String): Int {
        var cols = 0
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            cols += if (cp > 0x7f) 2 else 1
            i += Character.charCount(cp)
        }
        return cols
    }

    /** Display width of the first token of `text`, used to decide if the next line could have fit on the previous 80-col line. */
    fun firstTokenDisplayWidth(text: String): Int {
        val trimmed = text.trimStart()
        if (trimmed.isEmpty()) return 0
        LEADING_ASCII_TOKEN_RE.find(trimmed)?.let { m ->
            return minOf(36, m.value.length)
        }
        val firstCp = trimmed.codePointAt(0)
        val firstLen = Character.charCount(firstCp)
        var w = if (firstCp > 0x7f) 2 else 1
        if (firstLen < trimmed.length) {
            val rest = trimmed.substring(firstLen)
            if (CLOSING_CJK_PUNCT_RE.containsMatchIn(rest)) {
                val secondCp = rest.codePointAt(0)
                w += if (secondCp > 0x7f) 2 else 1
            }
        }
        return w
    }

    private fun isShortKeyValuePrefix(text: String): Boolean {
        val m = SHORT_KV_RE.find(text) ?: return false
        val key = m.groupValues[1].ifEmpty { m.groupValues[2] }
        if (key.equals("http", ignoreCase = true) || key.equals("https", ignoreCase = true)) return false
        return displayWidth(key) <= 18
    }

    /** True when a paragraph looks like ANSI art or a tabular layout whose hard breaks must stay intact. */
    fun isStructuredBlock(lines: List<List<JsonElement>>): Boolean {
        if (lines.size < 2) return false
        var multiBgLineCount = 0
        var tabularLineCount = 0
        for (line in lines) {
            val sb = StringBuilder()
            val bgs = HashSet<String>()
            var hasWhitespaceBg = false
            for (node in line) {
                if (Doc.type(node) == "text") {
                    val t = node["text"].str ?: ""
                    sb.append(t)
                    val bg = PttStyle.fromTextNode(node)?.bg
                    if (bg != null) {
                        bgs.add(bg)
                        if (t.isNotEmpty() && t.isBlank()) hasWhitespaceBg = true
                    }
                }
            }
            val raw = sb.toString()
            if (ART_CHARS_RE.containsMatchIn(raw)) return true
            if (hasWhitespaceBg || bgs.size >= 2) multiBgLineCount++
            if (TABULAR_ROW_RE.containsMatchIn(raw)) tabularLineCount++
        }
        return multiBgLineCount >= 2 || tabularLineCount >= 2
    }

    /** Decides whether `prevRaw` and `nextRaw` inside a PTT paragraph were wrapped by an 80-col BBS editor. */
    fun shouldJoinLines(
        prevRaw: String,
        nextRaw: String,
        paraWrapCol: Int = 0,
        inQuote: Boolean = false,
    ): Boolean {
        val prev = prevRaw.trimEnd()
        val prevTrim = prev.trimStart()
        val next = nextRaw.trim()
        if (prevTrim.isEmpty() || next.isEmpty()) return false
        if (ENDS_WITH_URL_RE.containsMatchIn(prev) || STARTS_WITH_URL_RE.containsMatchIn(next)) return false
        if (PTT_META_OR_DIVIDER_RE.containsMatchIn(prevTrim) || PTT_META_OR_DIVIDER_RE.containsMatchIn(next)) return false
        if (NEXT_INDENT_RE.containsMatchIn(nextRaw)) return false
        if (NEXT_LIST_RE.containsMatchIn(next)) return false
        if (NEXT_LABEL_RE.containsMatchIn(next)) return false
        if (isShortKeyValuePrefix(next)) return false
        if (SECTION_BRACKET_START_RE.containsMatchIn(next)) return false
        if (TRAILING_COLON_RE.containsMatchIn(prev)) return false
        val prevCols = displayWidth(prev)
        if (SECTION_BRACKET_ONLY_RE.matches(prevTrim) || (prevCols < 52 && isShortKeyValuePrefix(prevTrim))) return false

        val baseMin = if (inQuote) 48 else 52
        val sentenceEndMin = if (inQuote) 58 else 62
        val wrapTarget = if (inQuote) 64 else 68

        if (SENTENCE_END_RE.containsMatchIn(prev)) {
            return prevCols >= sentenceEndMin || (paraWrapCol >= sentenceEndMin && prevCols >= paraWrapCol - 6 && prevCols >= 52)
        }
        if (CONT_PUNCT_RE.containsMatchIn(prev)) {
            return prevCols >= 32
        }
        return prevCols >= baseMin ||
            (prevCols >= 38 && prevCols + 1 + firstTokenDisplayWidth(next) >= wrapTarget) ||
            (paraWrapCol >= 54 && prevCols >= maxOf(40, paraWrapCol - 10))
    }

    /** Computes the separator (`""` or `" "`) inserted when unwrapping two adjacent PTT lines. */
    fun joinSeparator(prevRaw: String, nextRaw: String): String {
        val prev = prevRaw.trimEnd()
        val next = nextRaw.trimStart()
        if (prev.isEmpty() || next.isEmpty()) return ""
        if (ASCII_PREV_END_RE.containsMatchIn(prev) && ASCII_NEXT_START_RE.containsMatchIn(next)) return " "
        val hadTrailingSpace = TRAILING_SPACE_RE.containsMatchIn(prevRaw)
        if (hadTrailingSpace) {
            val asciiToNonAscii = ENDS_ASCII_ALNUM_RE.containsMatchIn(prev) && STARTS_NON_ASCII_RE.containsMatchIn(next)
            val nonAsciiToAscii = ENDS_NON_ASCII_RE.containsMatchIn(prev) && STARTS_ASCII_ALNUM_RE.containsMatchIn(next)
            if (asciiToNonAscii || nonAsciiToAscii) return " "
        }
        return ""
    }

    private fun lineRawText(line: List<JsonElement>): String =
        buildString {
            for (n in line) {
                if (Doc.type(n) == "text") append(n["text"].str ?: "")
                else if (Doc.type(n) == "cardLink") append(n["attrs"]["label"].str ?: "")
            }
        }

    private fun lineHasImage(line: List<JsonElement>, isImageUrl: (String) -> Boolean): Boolean {
        for (n in line) {
            val t = Doc.type(n)
            if (t == "image" || t == "photo") return true
            if (t == "text") {
                val marks = n["marks"].arr
                if (marks != null) {
                    for (m in marks) {
                        if (m["type"].str == "link") {
                            val href = m["attrs"]["href"].str
                            if (href != null && isImageUrl(href)) return true
                        }
                    }
                }
                val txt = n["text"].str ?: ""
                if (txt.contains("http://", ignoreCase = true) || txt.contains("https://", ignoreCase = true)) {
                    for (m in BARE_URL_RE.findAll(txt)) {
                        if (isImageUrl(m.value)) return true
                    }
                }
            }
        }
        return false
    }

    private fun splitParagraphLines(children: List<JsonElement>): List<List<JsonElement>> {
        val lines = mutableListOf<MutableList<JsonElement>>(mutableListOf())
        for (child in children) {
            val t = Doc.type(child)
            if (t == "hardBreak") {
                lines.add(mutableListOf())
                continue
            }
            if (t == "text") {
                val txt = child["text"].str ?: ""
                if (txt.contains('\n') || txt.contains('\r')) {
                    val parts = txt.replace("\r\n", "\n").replace("\r", "\n").split('\n')
                    val marks = (child as? JsonObject)?.get("marks")
                    parts.forEachIndexed { i, part ->
                        if (i > 0) lines.add(mutableListOf())
                        if (part.isNotEmpty()) {
                            var node = jobj("type" to j("text"), "text" to j(part))
                            if (marks != null) node = node.with("marks", marks)
                            lines.last().add(node)
                        }
                    }
                    continue
                }
            }
            lines.last().add(child)
        }
        return lines
    }

    private fun trimTrailingSpaces(nodes: List<JsonElement>): List<JsonElement> {
        val out = nodes.toMutableList()
        while (out.isNotEmpty()) {
            val last = out.last()
            if (Doc.type(last) != "text") break
            val txt = last["text"].str ?: ""
            val trimmed = txt.trimEnd(' ', '\t')
            if (trimmed == txt) break
            if (trimmed.isEmpty()) {
                out.removeAt(out.lastIndex)
            } else {
                out[out.lastIndex] = (last as JsonObject).with("text", j(trimmed))
                break
            }
        }
        return out
    }

    private fun trimLeadingSpaces(nodes: List<JsonElement>): List<JsonElement> {
        val out = nodes.toMutableList()
        while (out.isNotEmpty()) {
            val first = out.first()
            if (Doc.type(first) != "text") break
            val txt = first["text"].str ?: ""
            val trimmed = txt.trimStart(' ', '\t')
            if (trimmed == txt) break
            if (trimmed.isEmpty()) {
                out.removeAt(0)
            } else {
                out[0] = (first as JsonObject).with("text", j(trimmed))
                break
            }
        }
        return out
    }

    /** Returns a reflowed copy of a TipTap JSON document for display-time PTT BBS reading. */
    fun reflowDoc(doc: JsonElement, isImageUrl: (String) -> Boolean = { false }): JsonElement {
        fun walk(node: JsonElement, inQuote: Boolean): JsonElement {
            val t = Doc.type(node)
            if (t == "codeBlock") return node
            val nextInQuote = inQuote || t == "blockquote"
            val children = node["content"].arr ?: return node

            if (t == "paragraph") {
                val lines = splitParagraphLines(children)
                if (lines.size < 2 || isStructuredBlock(lines)) return node
                val rawLines = lines.map(::lineRawText)
                val paraWrapCol = rawLines.dropLast(1).maxOfOrNull { displayWidth(it.trimEnd()) } ?: 0
                val imgLine = lines.map { lineHasImage(it, isImageUrl) }

                val out = mutableListOf<JsonElement>()
                var changed = false
                for (i in lines.indices) {
                    if (i == 0) {
                        out.addAll(lines[0])
                        continue
                    }
                    val prevRaw = rawLines[i - 1]
                    val nextRaw = rawLines[i]
                    val join = !imgLine[i - 1] && !imgLine[i] && shouldJoinLines(prevRaw, nextRaw, paraWrapCol, nextInQuote)
                    if (join) {
                        changed = true
                        val sep = joinSeparator(prevRaw, nextRaw)
                        val trimmedPrev = trimTrailingSpaces(out)
                        val trimmedNext = trimLeadingSpaces(lines[i])
                        val prevBg = trimmedPrev.lastOrNull()?.let(PttStyle::fromTextNode)?.bg
                        val nextBg = trimmedNext.firstOrNull()?.let(PttStyle::fromTextNode)?.bg
                        out.clear()
                        out.addAll(trimmedPrev)
                        if (sep.isNotEmpty()) {
                            val spaceNode = if (prevBg != null && prevBg == nextBg) {
                                jobj(
                                    "type" to j("text"),
                                    "text" to j(sep),
                                    "marks" to jarr(listOf(jobj("type" to j("pttStyle"), "attrs" to jobj("bg" to j(prevBg))))),
                                )
                            } else {
                                jobj("type" to j("text"), "text" to j(sep))
                            }
                            out.add(spaceNode)
                        }
                        out.addAll(trimmedNext)
                    } else {
                        out.add(jobj("type" to j("hardBreak")))
                        out.addAll(lines[i])
                    }
                }
                return if (changed && node is JsonObject) node.with("content", jarr(out)) else node
            }

            var childChanged = false
            val mapped = children.map { c ->
                val next = walk(c, nextInQuote)
                if (next !== c) childChanged = true
                next
            }
            return if (childChanged && node is JsonObject) node.with("content", jarr(mapped)) else node
        }
        return walk(doc, inQuote = false)
    }
}
