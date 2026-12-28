package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.net.URI
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/** Helpers for card bodies, which are TipTap (ProseMirror) JSON documents, as the web app's `content.ts`. */
object Doc {
    val empty: JsonElement = jobj("type" to j("doc"), "content" to jarr(listOf(jobj("type" to j("paragraph")))))

    /** A document of these blocks; with none, one empty paragraph, as ProseMirror keeps an empty document. */
    fun of(blocks: List<JsonElement>): JsonObject = jobj("type" to j("doc"), "content" to jarr(blocks.ifEmpty { listOf(jobj("type" to j("paragraph"))) }))

    /** A photo's block, with its size in pixels when known, so its shape is known before it loads (`PhotoShapes.ratios`). */
    fun photoNode(id: String, width: Double? = null, height: Double? = null): JsonObject =
        jobj("type" to j("photo"), "attrs" to if (width != null && height != null && width > 0 && height > 0) jobj("id" to j(id), "width" to j(width.roundToLong()), "height" to j(height.roundToLong())) else jobj("id" to j(id)))

    /**
     * A file as an entry holds it, with what else is known: a video's still and shape, a sound's length, and any
     * `extra` attributes.
     */
    fun fileNode(
        id: String, name: String, mime: String, size: Long, poster: String? = null, width: Double? = null, height: Double? = null,
        duration: Double? = null, extra: JsonObject = jobj(),
    ): JsonObject {
        var attrs = jobj("id" to j(id), "name" to j(name), "mime" to j(mime), "size" to j(size))
        poster?.let { attrs = attrs.with("poster", j(it)) }
        width?.let { attrs = attrs.with("width", j(it)) }
        height?.let { attrs = attrs.with("height", j(it)) }
        duration?.let { attrs = attrs.with("duration", j(it)) }
        return jobj("type" to j("file"), "attrs" to JsonObject(attrs + extra))
    }

    const val CODE_OPEN = ""
    const val CODE_CLOSE = ""
    const val HIDE_OPEN = ""
    const val HIDE_CLOSE = ""
    const val CARD_OPEN = "\uE005"
    const val CARD_SEP = "\uE006"
    const val CARD_CLOSE = "\uE007"
    const val HIDDEN_MASK = "•••"

    enum class Hidden { show, mark, mask }

    fun interface TitleOf { fun title(id: String, label: String): String }

    fun walk(node: JsonElement, visit: (JsonElement) -> Unit) {
        visit(node)
        node["content"].arr?.forEach { walk(it, visit) }
    }

    fun type(n: JsonElement?) = n["type"].str
    fun marks(n: JsonElement?) = n["marks"].arr?.mapNotNull { it["type"].str } ?: emptyList()
    fun isDoc(n: JsonElement) = type(n) == "doc"

    /** The body as plain text, a voice message's words among it. */
    fun plainText(node: JsonElement, titleOf: TitleOf? = null): String {
        val out = StringBuilder()
        var pendingSpace = false
        fun appendCollapsed(s: String) {
            for (ch in s) {
                if (ch.isWhitespace()) {
                    if (out.isNotEmpty()) pendingSpace = true
                } else {
                    if (pendingSpace) { out.append(' '); pendingSpace = false }
                    out.append(ch)
                }
            }
        }
        fun visit(n: JsonElement) {
            when (type(n)) {
                "text" -> n["text"].str?.let(::appendCollapsed)
                "cardLink" -> {
                    val label = n["attrs"]["label"].str ?: ""
                    appendCollapsed(titleOf?.title(n["attrs"]["id"].str ?: "", label) ?: label)
                }
                "hardBreak" -> if (out.isNotEmpty()) pendingSpace = true
                "file" -> n["attrs"]["transcript"].str?.let {
                    if (out.isNotEmpty()) pendingSpace = true
                    appendCollapsed(it)
                    if (out.isNotEmpty()) pendingSpace = true
                }
            }
            n["content"].arr?.let { children ->
                children.forEach(::visit)
                if (type(n) != "doc" && out.isNotEmpty()) pendingSpace = true
            }
        }
        visit(node)
        return out.toString()
    }

    fun linkedCardIds(node: JsonElement): List<String> {
        val ids = LinkedHashSet<String>()
        walk(node) { n -> if (type(n) == "cardLink") n["attrs"]["id"].str?.let(ids::add) }
        return ids.toList()
    }

    fun photoIds(node: JsonElement): List<String> {
        val ids = mutableListOf<String>()
        walk(node) { n -> if (type(n) == "photo") n["attrs"]["id"].str?.let(ids::add) }
        return ids
    }

    /**
     * IDs of companion attachments beside photos (`original`, `motion` Live Photo clip, and `edited` render),
     * kept on the server so they count as held as their photos do.
     */
    fun photoOriginalIds(node: JsonElement): List<String> {
        val ids = mutableListOf<String>()
        walk(node) { n ->
            if (type(n) != "photo") return@walk
            val a = n["attrs"]
            a["original"]["id"].str?.takeIf { it.isNotEmpty() }?.let(ids::add)
            a["motion"]["id"].str?.takeIf { it.isNotEmpty() }?.let(ids::add)
            a["edited"].str?.takeIf { it.isNotEmpty() }?.let(ids::add)
        }
        return ids
    }

    fun fileIds(node: JsonElement): List<String> {
        val ids = mutableListOf<String>()
        walk(node) { n -> if (type(n) == "file") n["attrs"]["id"].str?.let(ids::add) }
        return ids
    }

    /** Visual look of the first photo or video in a document (`"sticker"`, `"round"`, `"gif"`), if set. */
    fun mediaLook(node: JsonElement): String? {
        var found: String? = null
        walk(node) { n ->
            if (found != null) return@walk
            val t = type(n)
            if (t == "photo" || (t == "file" && n["attrs"]["mime"].str?.startsWith("video/") == true)) {
                found = parseLook(n["attrs"])
            }
        }
        return found
    }

    /** A document with no words, no photos and no files. */
    fun isBlank(node: JsonElement): Boolean {
        fun hasContent(n: JsonElement): Boolean {
            when (type(n)) {
                "text" -> if (n["text"].str?.any { !it.isWhitespace() } == true) return true
                "cardLink" -> if (n["attrs"]["label"].str?.any { !it.isWhitespace() } == true) return true
                "photo" -> if (n["attrs"]["id"].str != null) return true
                "file" -> if (n["attrs"]["id"].str != null || n["attrs"]["transcript"].str?.any { !it.isWhitespace() } == true) return true
            }
            val children = n["content"].arr ?: return false
            for (child in children) if (hasContent(child)) return true
            return false
        }
        return !hasContent(node)
    }

    /** A block's text on one line, with card links as their titles (optionally marked with `CARD_OPEN..CARD_SEP..CARD_CLOSE`). */
    fun inlineText(
        node: JsonElement,
        titleOf: TitleOf? = null,
        markCode: Boolean = false,
        hidden: Hidden = Hidden.show,
        markCards: Boolean = false,
    ): String {
        when (type(node)) {
            "text" -> {
                val text = node["text"].str ?: ""
                val isHidden = hidden != Hidden.show && text.isNotEmpty() && "hidden" in marks(node)
                if (isHidden && hidden == Hidden.mask) return HIDDEN_MASK
                val shown = if (markCode && text.isNotEmpty() && "code" in marks(node)) CODE_OPEN + text + CODE_CLOSE else text
                return if (isHidden) HIDE_OPEN + shown + HIDE_CLOSE else shown
            }
            "hardBreak" -> return "\n"
            "cardLink" -> {
                val id = node["attrs"]["id"].str ?: ""
                val label = node["attrs"]["label"].str ?: ""
                val shown = titleOf?.title(id, label) ?: label
                return if (markCards && id.isNotEmpty()) CARD_OPEN + id + CARD_SEP + shown + CARD_CLOSE else shown
            }
        }
        val text = node["content"].arr.orEmpty().joinToString("") { inlineText(it, titleOf, markCode, hidden, markCards) }
        return when (hidden) {
            Hidden.mark -> text.replace(HIDE_CLOSE + HIDE_OPEN, "")
            Hidden.mask -> text.replace(HIDDEN_MASK + HIDDEN_MASK, HIDDEN_MASK)
            Hidden.show -> text
        }
    }

    private val wikiLinkPattern = Regex("""\[\[([^\[\]\n]+)]]""")

    /** Replaces `[[Title]]` spans in non-code text nodes with ProseMirror `cardLink` nodes when `resolve(title)` matches. */
    fun resolveCardLinks(doc: JsonElement, resolve: (String) -> Pair<String, String>?): JsonElement {
        fun visit(node: JsonElement): JsonElement {
            val t = type(node)
            if (t == "codeBlock") return node
            val children = node["content"].arr ?: return node
            var changed = false
            val out = mutableListOf<JsonElement>()
            for (child in children) {
                if (type(child) == "text" && "code" !in marks(child)) {
                    val raw = child["text"].str ?: ""
                    val matches = wikiLinkPattern.findAll(raw).toList()
                    if (matches.isEmpty()) {
                        out.add(child)
                        continue
                    }
                    val marksEl = (child as? JsonObject)?.get("marks")
                    var cursor = 0
                    var replacedAny = false
                    for (m in matches) {
                        val hit = resolve(m.groupValues[1].trim()) ?: continue
                        if (m.range.first > cursor) {
                            var txt = jobj("type" to j("text"), "text" to j(raw.substring(cursor, m.range.first)))
                            if (marksEl != null) txt = txt.with("marks", marksEl)
                            out.add(txt)
                        }
                        out.add(jobj("type" to j("cardLink"), "attrs" to jobj("id" to j(hit.first), "label" to j(hit.second))))
                        cursor = m.range.last + 1
                        replacedAny = true
                    }
                    if (!replacedAny) {
                        out.add(child)
                    } else {
                        changed = true
                        if (cursor < raw.length) {
                            var txt = jobj("type" to j("text"), "text" to j(raw.substring(cursor)))
                            if (marksEl != null) txt = txt.with("marks", marksEl)
                            out.add(txt)
                        }
                    }
                } else {
                    val next = visit(child)
                    if (next !== child) changed = true
                    out.add(next)
                }
            }
            return if (changed && node is JsonObject) node.with("content", jarr(out)) else node
        }
        return visit(doc)
    }

    /** A run of a document's text: lines of plain text, or a code block, kept as typed. */
    sealed class PreviewPart {
        data class Text(val lines: List<String>) : PreviewPart()
        data class Code(val text: String, val language: String?, val prefix: String) : PreviewPart()
    }

    /** A document as runs of text lines, with list markers, and code blocks between them; trailing empty lines go. */
    fun previewParts(
        content: JsonElement,
        titleOf: TitleOf? = null,
        full: Boolean = false,
        markCode: Boolean = false,
        hidden: Hidden = Hidden.show,
        markCards: Boolean = false,
    ): List<PreviewPart> {
        val parts = mutableListOf<PreviewPart>()
        var currentLines: MutableList<String>? = null
        fun line(text: String) {
            val buf = currentLines ?: mutableListOf<String>().also {
                currentLines = it
                parts.add(PreviewPart.Text(it))
            }
            buf.add(text)
        }
        fun block(node: JsonElement, prefix: String) {
            val children = node["content"].arr.orEmpty()
            when (type(node)) {
                "bulletList", "orderedList" -> {
                    val start = (node["attrs"]["start"].long ?: 1).toInt()
                    children.forEachIndexed { i, item ->
                        val marker = if (type(node) == "bulletList") "• " else "${start + i}. "
                        item["content"].arr.orEmpty().forEachIndexed { k, child -> block(child, if (k == 0) prefix + marker else "$prefix  ") }
                    }
                }
                "taskList" -> children.forEach { item ->
                    val marker = if (item["attrs"]["checked"].bool == true) "☑ " else "☐ "
                    item["content"].arr.orEmpty().forEachIndexed { k, child -> block(child, if (k == 0) prefix + marker else "$prefix  ") }
                }
                "blockquote" -> children.forEach { block(it, if (full) "$prefix> " else prefix) }
                "doc" -> children.forEach { block(it, prefix) }
                "photo" -> if (full) {
                    val alt = node["attrs"]["alt"].str ?: ""
                    line("$prefix[Photo${if (alt.isEmpty()) "" else ": $alt"}]")
                }
                "file" -> if (full) {
                    val mime = node["attrs"]["mime"].str ?: ""
                    val name = node["attrs"]["name"].str ?: ""
                    val kind = when {
                        mime.startsWith("video/") -> "Video"
                        mime.startsWith("audio/") -> "Voice"
                        else -> "File"
                    }
                    line("$prefix[$kind: ${name.ifEmpty { "Untitled" }}]")
                    node["attrs"]["transcript"].str?.takeIf { it.isNotEmpty() }?.let { line("$prefix“$it”") }
                }
                "horizontalRule" -> if (full) line("$prefix———")
                "codeBlock" -> {
                    val language = node["attrs"]["language"].str?.takeIf { it.isNotEmpty() }
                    currentLines = null
                    parts.add(PreviewPart.Code(inlineText(node).trimEnd('\n'), language, prefix))
                }
                else -> (prefix + inlineText(node, titleOf, markCode, hidden, markCards)).split("\n").forEach(::line)
            }
        }
        block(content, "")
        while (parts.isNotEmpty()) {
            when (val last = parts.last()) {
                is PreviewPart.Code -> if (last.text.isNotBlank()) return parts else parts.removeAt(parts.size - 1)
                is PreviewPart.Text -> {
                    val lines = last.lines.dropLastWhile { it.isBlank() }
                    if (lines.isNotEmpty()) {
                        parts[parts.size - 1] = PreviewPart.Text(lines)
                        return parts
                    }
                    parts.removeAt(parts.size - 1)
                }
            }
        }
        return parts
    }

    fun previewLines(content: JsonElement, titleOf: TitleOf? = null, full: Boolean = false, hidden: Hidden = Hidden.show): List<String> =
        previewParts(content, titleOf, full, hidden = hidden).flatMap { part ->
            when (part) {
                is PreviewPart.Text -> part.lines
                is PreviewPart.Code -> {
                    val blank = part.prefix.map { if (it.isWhitespace()) it else ' ' }.joinToString("")
                    part.text.split("\n").mapIndexed { i, l -> (if (i == 0) part.prefix else blank) + l }
                }
            }
        }

    private fun shortened(line: String) = if (line.length > 80) line.take(79).trimEnd() + "…" else line
    // Each pattern is made once: making one is slow, and these run for every entry.
    private val marker = Regex("""^(• |\d+\. )""")
    private val picture = Regex("""(?i).*\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg)""")
    private val bulletLineRx = Regex("[-•*] (.*)")
    private val numberLineRx = Regex("(\\d{1,4})\\. (.*)")
    private val quoteLineRx = Regex("> ?(.*)")
    private val headingLineRx = Regex("(#{1,3}) (.+)")
    private fun stripMarker(line: String) = line.replace(marker, "").trim()

    private fun findFirstLine(content: JsonElement, titleOf: TitleOf? = null, hidden: Hidden = Hidden.mask): String? {
        fun find(node: JsonElement, prefix: String): String? {
            val children = node["content"].arr.orEmpty()
            return when (type(node)) {
                "bulletList", "orderedList" -> {
                    val start = (node["attrs"]["start"].long ?: 1).toInt()
                    children.forEachIndexed { i, item ->
                        val m = if (type(node) == "bulletList") "• " else "${start + i}. "
                        item["content"].arr.orEmpty().forEachIndexed { k, child ->
                            find(child, if (k == 0) prefix + m else "$prefix  ")?.let { return it }
                        }
                    }
                    null
                }
                "taskList" -> {
                    for (item in children) {
                        val m = if (item["attrs"]["checked"].bool == true) "☑ " else "☐ "
                        item["content"].arr.orEmpty().forEachIndexed { k, child ->
                            find(child, if (k == 0) prefix + m else "$prefix  ")?.let { return it }
                        }
                    }
                    null
                }
                "blockquote", "doc" -> {
                    for (child in children) find(child, prefix)?.let { return it }
                    null
                }
                "photo", "file", "horizontalRule" -> null
                "codeBlock" -> {
                    val text = inlineText(node).trimEnd('\n')
                    val blank = prefix.map { if (it.isWhitespace()) it else ' ' }.joinToString("")
                    text.lineSequence().mapIndexed { i, l -> (if (i == 0) prefix else blank) + l }.firstOrNull { it.isNotBlank() }
                }
                else -> (prefix + inlineText(node, titleOf = titleOf, hidden = hidden)).lineSequence().firstOrNull { it.isNotBlank() }
            }
        }
        return find(content, "")
    }

    /** The first non-blank line of text in the body without 80-char truncation, resolving card links via `titleOf`. */
    fun firstLineRaw(content: JsonElement, titleOf: TitleOf? = null): String {
        val line = findFirstLine(content, titleOf = titleOf, hidden = Hidden.show) ?: return ""
        return stripMarker(line)
    }

    /** The first line of text in the body, shortened to fit a title. Hidden words stay hidden. */
    fun firstLine(content: JsonElement): String {
        val line = findFirstLine(content, titleOf = null, hidden = Hidden.mask) ?: return ""
        return shortened(stripMarker(line))
    }

    // Links

    /** A web address in text. It stops before trailing punctuation or CJK punctuation. */
    private val urlInText = Regex("""\bhttps?://[^\s<>"'，。、；：！？（）【】「」『』《》]*[^\s<>"'.,;:!?)\]｝}，。、；：！？（）【】「」『』《》]""")

    /** Text cut into plain runs and web addresses. */
    fun splitLinks(text: String): List<Pair<String, String?>> {
        val parts = mutableListOf<Pair<String, String?>>()
        var at = 0
        for (m in urlInText.findAll(text)) {
            if (m.range.first > at) parts.add(text.substring(at, m.range.first) to null)
            parts.add(m.value to m.value)
            at = m.range.last + 1
        }
        if (at < text.length || parts.isEmpty()) parts.add(text.substring(at) to null)
        return parts
    }

    internal fun inlineWithLinks(line: String): List<JsonElement> = splitLinks(line).filter { it.first.isNotEmpty() }.map { (text, href) ->
        if (href != null) jobj("type" to j("text"), "text" to j(text), "marks" to jarr(listOf(jobj("type" to j("link"), "attrs" to jobj("href" to j(href))))))
        else jobj("type" to j("text"), "text" to j(text))
    }

    /** A body made from typed text: one paragraph per line, with web addresses as links. */
    fun fromText(text: String): JsonElement {
        val t = text.replace("\r\n", "\n").replace("\r", "\n").trim('\n')
        // As the web's box reads what's typed: "- " or "• " starts a bulleted list, "1. " a numbered one, "> " a quote
        // and "# " or "## " a heading; anything else is a paragraph.
        fun paragraph(line: String) = if (line.isEmpty()) jobj("type" to j("paragraph")) else jobj("type" to j("paragraph"), "content" to jarr(inlineWithLinks(line)))
        fun item(line: String) = jobj("type" to j("listItem"), "content" to jarr(listOf(paragraph(line))))
        val blocks = mutableListOf<JsonElement>()
        val bullets = mutableListOf<JsonElement>()
        val numbers = mutableListOf<JsonElement>()
        val quoted = mutableListOf<JsonElement>()
        var start = 1
        fun flush() {
            if (bullets.isNotEmpty()) { blocks.add(jobj("type" to j("bulletList"), "content" to jarr(bullets.toList()))); bullets.clear() }
            if (numbers.isNotEmpty()) { blocks.add(jobj("type" to j("orderedList"), "attrs" to jobj("start" to j(start)), "content" to jarr(numbers.toList()))); numbers.clear() }
            if (quoted.isNotEmpty()) { blocks.add(jobj("type" to j("blockquote"), "content" to jarr(quoted.toList()))); quoted.clear() }
        }
        for (line in t.split("\n")) {
            val bullet = bulletLineRx.matchEntire(line)
            if (bullet != null) { if (bullets.isEmpty()) flush(); bullets.add(item(bullet.groupValues[1])); continue }
            val number = numberLineRx.matchEntire(line)
            if (number != null) { if (numbers.isEmpty()) { flush(); start = number.groupValues[1].toInt() }; numbers.add(item(number.groupValues[2])); continue }
            val quote = quoteLineRx.matchEntire(line)
            if (quote != null) { if (quoted.isEmpty()) flush(); quoted.add(paragraph(quote.groupValues[1])); continue }
            val heading = headingLineRx.matchEntire(line)
            if (heading != null) { flush(); blocks.add(jobj("type" to j("heading"), "attrs" to jobj("level" to j(heading.groupValues[1].length)), "content" to jarr(inlineWithLinks(heading.groupValues[2])))); continue }
            flush(); blocks.add(paragraph(line))
        }
        flush()
        return jobj("type" to j("doc"), "content" to jarr(blocks))
    }

    /** Web addresses in the body, from links and from addresses typed as plain text, each once and in order. */
    fun linkUrls(content: JsonElement): List<String> {
        val urls = LinkedHashSet<String>()
        walk(content) { n ->
            if (type(n) != "text") return@walk
            val href = n["marks"].arr?.firstOrNull { it["type"].str == "link" }?.get("attrs")?.get("href").str
            if (href != null && (href.lowercase().startsWith("http://") || href.lowercase().startsWith("https://"))) urls.add(href)
            else urlInText.findAll(n["text"].str ?: "").forEach { urls.add(it.value) }
        }
        return urls.toList()
    }

    fun siteName(url: String): String = runCatching { URI(url).host?.removePrefix("www.") }.getOrNull() ?: url

    fun isImageUrl(url: String): Boolean = runCatching {
        picture.matches(URI(url).path ?: "")
    }.getOrDefault(false)

    /** A single pasted web picture address (or raster `data:image/` URI), trimmed, when that's all the text holds. */
    fun standaloneImageUrl(text: String): String? {
        val trimmed = text.trim()
        if (trimmed.isEmpty() || trimmed.any { it.isWhitespace() }) return null
        val lower = trimmed.lowercase()
        if (lower.startsWith("data:image/")) return if (lower.startsWith("data:image/svg")) null else trimmed
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) return null
        val path = runCatching { URI(trimmed).path ?: "" }.getOrDefault("").lowercase()
        if (path.endsWith(".svg") || !isImageUrl(trimmed)) return null
        return trimmed
    }

    /**
     * Detects a single paste that inserted a standalone picture URL into `old` to produce `new`, returning the URL
     * and the text with that pasted URL removed. Character-by-character typing never matches.
     */
    fun extractInsertedImageUrl(old: String, new: String): Pair<String, String>? {
        if (new.length <= old.length) return null
        var prefix = 0
        while (prefix < old.length && prefix < new.length && old[prefix] == new[prefix]) prefix++
        var suffix = 0
        while (suffix < old.length - prefix && suffix < new.length - prefix && old[old.length - 1 - suffix] == new[new.length - 1 - suffix]) suffix++
        val inserted = new.substring(prefix, new.length - suffix)
        if (inserted.length < 12) return null
        val url = standaloneImageUrl(inserted) ?: return null
        val restored = old.substring(0, prefix) + old.substring(old.length - suffix)
        return url to restored
    }

    /** Decodes a base64 `data:image/` URI (excluding SVG) into raw bytes. */
    fun decodeDataImage(url: String): ByteArray? {
        val lower = url.lowercase()
        if (!lower.startsWith("data:image/") || lower.startsWith("data:image/svg")) return null
        val comma = url.indexOf(',')
        if (comma < 0 || !url.substring(0, comma).lowercase().contains(";base64")) return null
        val body = url.substring(comma + 1).filterNot { it.isWhitespace() }
        return unb64(body)
    }

    data class PastedPictures(val sources: List<String>, val alone: Boolean)

    private val imgTagRx = Regex("""<img\b[^>]*>""", RegexOption.IGNORE_CASE)
    private val imgSrcRx = Regex("""\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", RegexOption.IGNORE_CASE)
    private val htmlStripRxs = listOf(
        Regex("""<(script|style|title)\b[\s\S]*?</\1\s*>""", RegexOption.IGNORE_CASE),
        Regex("""<!--[\s\S]*?-->"""),
        Regex("""<[^>]*>"""),
    )
    private val htmlHexEntity = Regex("""&#x([0-9a-f]+);""", RegexOption.IGNORE_CASE)
    private val htmlDecEntity = Regex("""&#(\d+);""")
    private val htmlNamedEntity = Regex("""&([a-z]+);""", RegexOption.IGNORE_CASE)
    private val htmlEntities = mapOf("amp" to "&", "lt" to "<", "gt" to ">", "quot" to "\"", "apos" to "'", "nbsp" to " ")

    /** The pictures in pasted HTML, by address, and whether they're all there is, matching the web's `picturesInHtml`. */
    fun picturesInHtml(html: String): PastedPictures {
        fun decode(s: String): String = s
            .replace(htmlHexEntity) { m -> m.groupValues[1].toIntOrNull(16)?.takeIf(Character::isValidCodePoint)?.let { String(Character.toChars(it)) } ?: m.value }
            .replace(htmlDecEntity) { m -> m.groupValues[1].toIntOrNull()?.takeIf(Character::isValidCodePoint)?.let { String(Character.toChars(it)) } ?: m.value }
            .replace(htmlNamedEntity) { m -> htmlEntities[m.groupValues[1].lowercase()] ?: m.value }
        val sources = mutableListOf<String>()
        for (tag in imgTagRx.findAll(html)) {
            val m = imgSrcRx.find(tag.value) ?: continue
            val raw = m.groupValues[1].ifEmpty { m.groupValues[2].ifEmpty { m.groupValues[3] } }
            val address = decode(raw).trim()
            val lower = address.lowercase()
            if ((lower.startsWith("http://") || lower.startsWith("https://") || (lower.startsWith("data:image/") && !lower.startsWith("data:image/svg"))) && address !in sources) {
                sources.add(address)
            }
        }
        var stripped = html
        for (rx in htmlStripRxs) stripped = rx.replace(stripped, "")
        return PastedPictures(sources, decode(stripped).isBlank())
    }

    fun hasPhoto(content: JsonElement) = photoIds(content).isNotEmpty() || linkUrls(content).any(::isImageUrl)

    /** Whether the body holds a node of this type, or a text node with this mark. */
    fun holds(content: JsonElement, type: String, mark: Boolean = false): Boolean {
        var found = false
        walk(content) { n ->
            if (!found && (if (mark) type in marks(n) else type(n) == type)) found = true
        }
        return found
    }

    fun checklistProgress(content: JsonElement): Pair<Int, Int>? {
        var done = 0
        var total = 0
        walk(content) { n ->
            if (type(n) == "taskItem") {
                total++
                if (n["attrs"]["checked"].bool == true) done++
            }
        }
        return if (total > 0) done to total else null
    }

    // Files

    data class Cue(val start: Double, val text: String)

    data class FileInfo(
        val id: String,
        val name: String,
        val mime: String?,
        val size: Long?,
        val poster: String? = null,
        val width: Double? = null,
        val height: Double? = null,
        val duration: Double? = null,
        val transcript: String? = null,
        val language: String? = null,
        val cues: List<Cue> = emptyList(),
        val peaks: List<Double> = emptyList(),
    ) {
        val isVideo get() = mime?.startsWith("video/") == true
        val isAudio get() = mime?.startsWith("audio/") == true
    }

    private fun positive(v: JsonElement?) = v.double?.takeIf { it.isFinite() && it > 0 }

    fun files(content: JsonElement): List<FileInfo> {
        val out = mutableListOf<FileInfo>()
        walk(content) { n ->
            if (type(n) != "file") return@walk
            val a = n["attrs"]
            val id = a["id"].str ?: return@walk
            val mime = a["mime"].str?.takeIf { it.isNotEmpty() }
            var f = FileInfo(id, a["name"].str?.takeIf { it.isNotEmpty() } ?: "Untitled", mime, a["size"].long?.takeIf { it >= 0 })
            if (f.isVideo) f = f.copy(poster = a["poster"].str?.takeIf { it.isNotEmpty() }, width = positive(a["width"]), height = positive(a["height"]), duration = positive(a["duration"]))
            if (f.isAudio) f = f.copy(
                duration = positive(a["duration"]), transcript = a["transcript"].str, language = a["language"].str?.takeIf { it.isNotEmpty() },
                cues = a["cues"].arr?.mapNotNull { c -> val s = c["start"].double; val t = c["text"].str; if (s != null && s >= 0 && t != null) Cue(s, t) else null } ?: emptyList(),
                peaks = a["peaks"].arr?.mapNotNull { it.double?.coerceIn(0.0, 100.0) } ?: emptyList(),
            )
            out.add(f)
        }
        return out
    }

    sealed class Media(open val id: String, open val look: String? = null) {
        /** `ratio`, its width over its height, where its block says (one added since 2026-11-26 keeps its size). */
        data class Photo(override val id: String, val ratio: Double? = null, override val look: String? = null) : Media(id, look)
        data class Video(val file: FileInfo, override val look: String? = null) : Media(file.id, look)
    }

    private fun parseLook(attrs: JsonElement?): String? =
        attrs["look"].str?.takeIf { it == "sticker" || it == "round" || it == "gif" }

    fun media(content: JsonElement): List<Media> {
        val items = mutableListOf<Media>()
        walk(content) { n ->
            if (type(n) == "photo") n["attrs"]["id"].str?.let {
                val w = positive(n["attrs"]["width"])
                val h = positive(n["attrs"]["height"])
                items.add(Media.Photo(it, if (w != null && h != null) w / h else null, parseLook(n["attrs"])))
            }
            if (type(n) == "file") files(n).firstOrNull()?.takeIf { it.isVideo }?.let { items.add(Media.Video(it, parseLook(n["attrs"]))) }
        }
        return items
    }

    fun posterId(videoId: String) = "$videoId-poster"

    fun clipLength(seconds: Double): String {
        val s = maxOf(0, seconds.roundToInt())
        val h = s / 3600
        val m = (s % 3600) / 60
        return if (h > 0) "%d:%02d:%02d".format(h, m, s % 60) else "%d:%02d".format(m, s % 60)
    }

}
