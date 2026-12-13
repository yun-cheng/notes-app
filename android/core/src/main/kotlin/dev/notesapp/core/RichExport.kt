package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.io.ByteArrayOutputStream
import java.net.URLEncoder
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Rich export helpers across Android:
 * - RFC 5545 `.ics` calendar export for dated Todo cards (matches Web & Server byte-for-byte in structure)
 * - Scoped Markdown + Media `.zip` archive with `assets/` and relative Markdown link rewriting
 * - Self-contained printable HTML document
 */
object RichExport {
    data class MediaZipResult(val zipBytes: ByteArray, val cardCount: Int, val assetCount: Int)
    data class AssetBytes(val bytes: ByteArray, val mime: String = "application/octet-stream", val name: String? = null)

    private val SAFE_NAME_INVALID = Regex("""[/\\:*?"<>|\x00-\x1f]""")
    private val SPACES = Regex("""\s+""")
    private val ATTACH_LINK = Regex("""\(attachment:([^)]+)\)""")

    private val MIME_EXT = mapOf(
        "image/jpeg" to "jpg",
        "image/png" to "png",
        "image/webp" to "webp",
        "image/gif" to "gif",
        "image/avif" to "avif",
        "image/heic" to "heic",
        "video/mp4" to "mp4",
        "video/quicktime" to "mov",
        "video/webm" to "webm",
        "audio/webm" to "webm",
        "audio/mp4" to "m4a",
        "audio/mpeg" to "mp3",
        "audio/ogg" to "ogg",
        "application/pdf" to "pdf",
        "text/plain" to "txt",
    )

    private fun safeName(title: String, fallback: String = "Untitled"): String {
        val name = title.replace(SAFE_NAME_INVALID, " ").replace(SPACES, " ").trim().trimStart('.')
        return name.take(80).trim().ifEmpty { fallback }
    }

    private fun sniffMime(bytes: ByteArray): String {
        if (bytes.size >= 3 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte() && bytes[2] == 0xFF.toByte()) return "image/jpeg"
        if (bytes.size >= 8 && bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte() && bytes[2] == 0x4E.toByte() && bytes[3] == 0x47.toByte()) return "image/png"
        if (bytes.size >= 6 && bytes[0] == 'G'.code.toByte() && bytes[1] == 'I'.code.toByte() && bytes[2] == 'F'.code.toByte()) return "image/gif"
        if (bytes.size >= 12 && bytes[0] == 'R'.code.toByte() && bytes[1] == 'I'.code.toByte() && bytes[2] == 'F'.code.toByte() && bytes[3] == 'F'.code.toByte() &&
            bytes[8] == 'W'.code.toByte() && bytes[9] == 'E'.code.toByte() && bytes[10] == 'B'.code.toByte() && bytes[11] == 'P'.code.toByte()
        ) return "image/webp"
        if (bytes.size >= 4 && bytes[0] == '%'.code.toByte() && bytes[1] == 'P'.code.toByte() && bytes[2] == 'D'.code.toByte() && bytes[3] == 'F'.code.toByte()) return "application/pdf"
        if (bytes.size >= 12 && bytes[4] == 'f'.code.toByte() && bytes[5] == 't'.code.toByte() && bytes[6] == 'y'.code.toByte() && bytes[7] == 'p'.code.toByte()) {
            val brand = String(bytes, 8, 4, Charsets.US_ASCII).lowercase(Locale.US)
            return when {
                brand.startsWith("hei") || brand == "mif1" -> "image/heic"
                brand.startsWith("avi") -> "image/avif"
                brand == "qt  " -> "video/quicktime"
                else -> "video/mp4"
            }
        }
        return "application/octet-stream"
    }

    private fun assetFilename(id: String, givenName: String?, mime: String, bytes: ByteArray, used: MutableSet<String>): String {
        val rawBase = if (!givenName.isNullOrBlank()) safeName(givenName, id.take(12)) else id.take(16)
        val dot = rawBase.lastIndexOf('.')
        var stem = if (dot > 0) rawBase.substring(0, dot) else rawBase
        var ext = if (dot > 0) rawBase.substring(dot + 1).filter { it.isLetterOrDigit() }.lowercase(Locale.US) else ""
        if (ext.isEmpty()) {
            val resolvedMime = if (mime.equals("application/octet-stream", ignoreCase = true) || mime.isBlank()) sniffMime(bytes) else mime
            ext = MIME_EXT[resolvedMime.substringBefore(';').trim().lowercase(Locale.US)] ?: "bin"
        }
        if (stem.isEmpty()) stem = id.take(12)
        var candidate = "$stem.$ext"
        var n = 2
        while (candidate.lowercase(Locale.US) in used) candidate = "$stem-${n++}.$ext"
        used.add(candidate.lowercase(Locale.US))
        return candidate
    }

    /** Collects primary attachment references `(id, name)` from all pages of `card`. */
    fun heldAttachments(card: Card): List<Pair<String, String?>> {
        val seen = LinkedHashMap<String, String?>()
        val pages = listOf(card.content) + card.turnPages
        for (page in pages) {
            for (id in Doc.photoIds(page)) seen.putIfAbsent(id, null)
            for (f in Doc.files(page)) seen.putIfAbsent(f.id, f.name)
        }
        return seen.entries.map { it.key to it.value }
    }

    private fun encodePathSegment(name: String): String =
        URLEncoder.encode(name, "UTF-8").replace("+", "%20")

    fun markdownMediaZip(
        index: CardIndex,
        cards: List<Card>,
        loadAsset: ((id: String, name: String?) -> AssetBytes?)? = null,
    ): MediaZipResult {
        val live = cards.filter { !it.deleted && !it.sealed }
        val folder = mapOf(CardType.note to "notes", CardType.todo to "todos", CardType.tag to "tags")
        val assetMap = LinkedHashMap<String, String>()
        val usedAssets = mutableSetOf<String>()

        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { z ->
            if (loadAsset != null) {
                val wanted = LinkedHashMap<String, String?>()
                for (card in live) {
                    for ((id, name) in heldAttachments(card)) wanted.putIfAbsent(id, name)
                }
                for ((id, name) in wanted) {
                    val loaded = runCatching { loadAsset(id, name) }.getOrNull() ?: continue
                    if (loaded.bytes.isEmpty()) continue
                    val fname = assetFilename(id, loaded.name ?: name, loaded.mime, loaded.bytes, usedAssets)
                    z.putNextEntry(ZipEntry("assets/$fname"))
                    z.write(loaded.bytes)
                    z.closeEntry()
                    assetMap[id] = fname
                }
            }

            val usedPaths = mutableSetOf<String>()
            for (card in live) {
                val base = safeName(card.title.ifBlank { card.displayTitle })
                var path = "${folder[card.type]}/$base.md"
                var n = 2
                while (path.lowercase(Locale.US) in usedPaths) path = "${folder[card.type]}/$base (${n++}).md"
                usedPaths.add(path.lowercase(Locale.US))

                val front = mutableListOf("id: ${card.id}", "type: ${card.type.name}", "title: ${j(card.title)}")
                if (card.template) front.add("template: true")
                if (card.type == CardType.todo) {
                    front.add("status: ${if (card.isDone) "done" else "open"}")
                    card.start?.let { front.add("start: $it") }
                    card.due?.let { d ->
                        front.add("due: $d")
                        card.dueTime?.let { front.add("time: \"$it\"") }
                        card.repeat?.let { front.add("repeat: ${it.word}") }
                    }
                }
                val tags = index.resolveTags(card.tags)
                if (tags.isNotEmpty()) front.add("tags: [${tags.joinToString(", ") { j(it.title).toString() }}]")
                front.add("created: ${Instant.ofEpochMilli(card.createdAt)}")
                front.add("updated: ${Instant.ofEpochMilli(card.updatedAt)}")

                val pages = card.turnPages.withIndex().joinToString("") { (i, p) -> "\n\n## Page ${i + 2}\n\n" + Markdown.from(p, index.titleOf) }
                val entries = if (card.isStack) index.stackEntries(card) else emptyList()
                val stacked = if (entries.isEmpty()) "" else "\n\n## In this stack\n\n" + entries.withIndex().joinToString("\n") { (i, e) -> "${i + 1}. [[${index.linkTitle(e.id, e.displayTitle)}]]" }
                var body = Markdown.from(card.content, index.titleOf) + pages + stacked
                if (assetMap.isNotEmpty()) {
                    body = ATTACH_LINK.replace(body) { m ->
                        val file = assetMap[m.groupValues[1]]
                        if (file != null) "(../assets/${encodePathSegment(file)})" else m.value
                    }
                }
                val md = "---\n${front.joinToString("\n")}\n---\n\n# ${card.title.ifBlank { card.displayTitle }}\n\n$body\n"
                z.putNextEntry(ZipEntry(path))
                z.write(md.toByteArray(Charsets.UTF_8))
                z.closeEntry()
            }
        }
        return MediaZipResult(out.toByteArray(), live.size, assetMap.size)
    }

    // ── Outgoing RFC 5545 .ics calendar export ─────────────────────────────

    private fun escapeIcs(raw: String): String = raw
        .replace("\\", "\\\\")
        .replace("\r\n", "\\n")
        .replace("\r", "\\n")
        .replace("\n", "\\n")
        .replace(";", "\\;")
        .replace(",", "\\,")

    private fun utf8ByteLen(cp: Int): Int = when {
        cp <= 0x7F -> 1
        cp <= 0x7FF -> 2
        cp <= 0xFFFF -> 3
        else -> 4
    }

    /** RFC 5545 section 3.1: folds by Unicode code point at 75 UTF-8 octets so surrogate pairs/emoji never split. */
    private fun foldIcsLine(line: String): String {
        if (line.toByteArray(Charsets.UTF_8).size <= 75) return line
        val out = mutableListOf<String>()
        val cur = StringBuilder()
        var curBytes = 0
        var i = 0
        while (i < line.length) {
            val cp = Character.codePointAt(line, i)
            val charCount = Character.charCount(cp)
            val b = utf8ByteLen(cp)
            if (curBytes + b > 75 && cur.isNotEmpty()) {
                out.add(cur.toString())
                cur.setLength(0)
                cur.append(' ').appendCodePoint(cp)
                curBytes = 1 + b
            } else {
                cur.appendCodePoint(cp)
                curBytes += b
            }
            i += charCount
        }
        if (cur.isNotEmpty()) out.add(cur.toString())
        return out.joinToString("\r\n")
    }

    private fun shiftDateKey(dateKey: String, deltaDays: Long): String =
        runCatching { LocalDate.parse(dateKey).plusDays(deltaDays).toString() }.getOrDefault(dateKey)

    private fun addOneHour(dateKey: String, timeKey: String): Pair<String, String> {
        val parts = timeKey.split(':')
        if (parts.size != 2) return dateKey to timeKey
        val hh = parts[0].toIntOrNull() ?: return dateKey to timeKey
        val mm = parts[1].toIntOrNull() ?: return dateKey to timeKey
        return if (hh < 23) dateKey to String.format(Locale.US, "%02d:%02d", hh + 1, mm)
        else shiftDateKey(dateKey, 1) to String.format(Locale.US, "00:%02d", mm)
    }

    private fun icsUtcStamp(ms: Long): String {
        val dt = ZonedDateTime.ofInstant(Instant.ofEpochMilli(ms), ZoneOffset.UTC)
        return String.format(
            Locale.US, "%04d%02d%02dT%02d%02d%02dZ",
            dt.year, dt.monthValue, dt.dayOfMonth, dt.hour, dt.minute, dt.second,
        )
    }

    fun todosToIcs(
        cards: List<Card>,
        calendarName: String = "Notes Todos",
        includeDone: Boolean = false,
        now: Long = System.currentTimeMillis(),
    ): String {
        val calName = calendarName.trim().ifEmpty { "Notes Todos" }
        val lines = mutableListOf(
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Notes App//Todos//EN",
            "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH",
            "X-WR-CALNAME:${escapeIcs(calName)}",
        )
        val datedTodos = cards
            .filter { it.type == CardType.todo && !it.deleted && !it.archived && !it.template && !it.sealed && !it.due.isNullOrEmpty() && (includeDone || !it.isDone) }
            .sortedBy { it.due.orEmpty() }

        for (card in datedTodos) {
            val due = card.due?.takeIf { DateKey.isKey(it) } ?: continue
            val start = card.start?.takeIf { DateKey.isKey(it) && it <= due } ?: due
            val body = Doc.plainText(card.content).trim()
            val summary = (card.title.trim().ifEmpty { body.lineSequence().firstOrNull()?.trim().orEmpty() }.ifEmpty { "Untitled todo" }).take(200)
            val safeUid = card.id.replace(Regex("[\\r\\n\\s]+"), "-")
            lines.add("BEGIN:VEVENT")
            lines.add("UID:$safeUid@notes-app")
            lines.add("DTSTAMP:${icsUtcStamp(if (card.updatedAt > 0) card.updatedAt else now)}")
            val dueTime = card.dueTime
            if (!dueTime.isNullOrEmpty() && start == due) {
                val (endD, endT) = addOneHour(due, dueTime)
                lines.add("DTSTART:${start.replace("-", "")}T${dueTime.replace(":", "")}00")
                lines.add("DTEND:${endD.replace("-", "")}T${endT.replace(":", "")}00")
            } else {
                val exclusiveEnd = shiftDateKey(due, 1)
                lines.add("DTSTART;VALUE=DATE:${start.replace("-", "")}")
                lines.add("DTEND;VALUE=DATE:${exclusiveEnd.replace("-", "")}")
            }
            lines.add("SUMMARY:${escapeIcs(if (card.isDone) "✓ $summary" else summary)}")
            if (body.isNotEmpty()) lines.add("DESCRIPTION:${escapeIcs(body.take(4000))}")
            // RFC 5545 §3.8.1.11: VEVENT allows TENTATIVE | CONFIRMED | CANCELLED (not COMPLETED).
            lines.add("STATUS:CONFIRMED")
            lines.add("END:VEVENT")
        }
        lines.add("END:VCALENDAR")
        return lines.joinToString("\r\n", transform = ::foldIcsLine) + "\r\n"
    }

    // ── Clean printable HTML export ────────────────────────────────────────

    private fun escapeHtml(s: String): String = s
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&#39;")

    private fun renderInlineHtml(nodes: List<JsonElement>?, titleOf: (String, String) -> String): String =
        nodes.orEmpty().joinToString("") { el ->
            val obj = el.obj ?: return@joinToString ""
            when (obj["type"].str) {
                "hardBreak" -> "<br/>"
                "cardLink" -> {
                    val attrs = obj["attrs"].obj
                    val label = titleOf(attrs?.get("id").str.orEmpty(), attrs?.get("label").str.orEmpty())
                    "<span class=\"chip\">${escapeHtml(label)}</span>"
                }
                "text" -> {
                    var html = escapeHtml(obj["text"].str.orEmpty())
                    for (m in obj["marks"].arr.orEmpty()) {
                        val mo = m.obj ?: continue
                        when (mo["type"].str) {
                            "code" -> html = "<code>$html</code>"
                            "bold" -> html = "<strong>$html</strong>"
                            "italic" -> html = "<em>$html</em>"
                            "strike" -> html = "<del>$html</del>"
                            "link" -> {
                                val href = mo["attrs"].obj?.get("href").str?.trim().orEmpty()
                                if (href.startsWith("http://", true) || href.startsWith("https://", true) || href.startsWith("mailto:", true)) {
                                    html = "<a href=\"${escapeHtml(href)}\">$html</a>"
                                }
                            }
                        }
                    }
                    html
                }
                else -> ""
            }
        }

    private fun renderBlocksHtml(nodes: List<JsonElement>?, titleOf: (String, String) -> String): String =
        nodes.orEmpty().mapNotNull { el ->
            val obj = el.obj ?: return@mapNotNull null
            when (obj["type"].str) {
                "paragraph" -> renderInlineHtml(obj["content"].arr, titleOf).takeIf(String::isNotEmpty)?.let { "<p>$it</p>" }
                "heading" -> {
                    val lvl = (obj["attrs"].obj?.get("level").long ?: 2L).toInt().coerceIn(1, 6)
                    "<h$lvl>${renderInlineHtml(obj["content"].arr, titleOf)}</h$lvl>"
                }
                "bulletList" -> "<ul>" + obj["content"].arr.orEmpty().joinToString("") { "<li>${renderBlocksHtml(it.obj?.get("content").arr, titleOf)}</li>" } + "</ul>"
                "orderedList" -> "<ol>" + obj["content"].arr.orEmpty().joinToString("") { "<li>${renderBlocksHtml(it.obj?.get("content").arr, titleOf)}</li>" } + "</ol>"
                "taskList" -> "<ul class=\"tasks\">" + obj["content"].arr.orEmpty().joinToString("") { li ->
                    val checked = li.obj?.get("attrs").obj?.get("checked").bool == true
                    "<li>${if (checked) "☑" else "☐"} ${renderBlocksHtml(li.obj?.get("content").arr, titleOf)}</li>"
                } + "</ul>"
                "blockquote" -> "<blockquote>${renderBlocksHtml(obj["content"].arr, titleOf)}</blockquote>"
                "codeBlock" -> {
                    val code = obj["content"].arr.orEmpty().joinToString("") { it.obj?.get("text").str.orEmpty() }
                    "<pre><code>${escapeHtml(code)}</code></pre>"
                }
                "photo" -> "<p class=\"muted\">[Photo: ${escapeHtml(obj["attrs"].obj?.get("alt").str ?: "Photo")}]</p>"
                "file" -> {
                    val name = escapeHtml(obj["attrs"].obj?.get("name").str ?: "Attachment")
                    val transcript = obj["attrs"].obj?.get("transcript").str?.trim().orEmpty()
                    "<p class=\"muted\">📎 $name</p>" + if (transcript.isNotEmpty()) "<blockquote>${escapeHtml(transcript)}</blockquote>" else ""
                }
                "horizontalRule" -> "<hr/>"
                else -> renderInlineHtml(obj["content"].arr, titleOf).takeIf(String::isNotEmpty)
            }
        }.joinToString("\n")

    fun cardsToPrintableHtml(index: CardIndex, cards: List<Card>, title: String = "Notes Export"): String {
        val live = cards.filter { !it.deleted && !it.sealed && it.type != CardType.tag }
        val sections = live.joinToString("\n") { card ->
            val tags = index.resolveTags(card.tags)
            val meta = buildList {
                if (card.type == CardType.todo) {
                    add(if (card.isDone) "Done" else "Todo")
                    card.due?.let { d -> add("Due $d" + (card.dueTime?.let { " $it" } ?: "")) }
                }
                add(Instant.ofEpochMilli(card.createdAt).toString().take(10))
            }
            val tagHtml = tags.joinToString(" ") { "<span class=\"tag\">#${escapeHtml(it.title)}</span>" }
            val pages = (listOf(card.content) + card.turnPages).withIndex().joinToString("\n") { (i, p) ->
                (if (i > 0) "<div class=\"page-sep\">Page ${i + 1}</div>" else "") + renderBlocksHtml(p.obj?.get("content").arr) { id, fb -> index.linkTitle(id, fb) }
            }
            """<article class="entry"><header><h2>${escapeHtml(card.title.ifBlank { card.displayTitle })}</h2><div class="meta">${escapeHtml(meta.joinToString(" · "))} $tagHtml</div></header><div class="body">$pages</div></article>"""
        }
        return """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1c1b18; background: #fff; max-width: 760px; margin: 0 auto; padding: 32px 24px; line-height: 1.6; }
  h1 { font-size: 1.75rem; margin: 0 0 8px; }
  .subtitle { color: #6b675f; font-size: 0.9rem; margin-bottom: 28px; }
  .entry { border-top: 1px solid #e6e2d8; padding: 20px 0; break-inside: avoid; }
  .entry h2 { font-size: 1.25rem; margin: 0 0 6px; }
  .meta { color: #6b675f; font-size: 0.85rem; margin-bottom: 12px; display: flex; flex-wrap: wrap; gap: 6px; }
  .tag, .chip { background: #f3efe6; color: #4a463f; padding: 1px 8px; border-radius: 999px; font-size: 0.8rem; }
  blockquote { border-left: 3px solid #d4cfc4; margin: 12px 0; padding: 4px 14px; color: #4a463f; }
  pre { background: #f6f4ef; padding: 12px; border-radius: 8px; overflow-x: auto; }
  .tasks { list-style: none; padding-left: 4px; }
  .muted { color: #7a766d; font-size: 0.9rem; }
</style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <div class="subtitle">${live.size} ${if (live.size == 1) "entry" else "entries"}</div>
  $sections
</body>
</html>"""
    }
}
