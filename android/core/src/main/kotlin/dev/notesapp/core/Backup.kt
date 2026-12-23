package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream

/** Backups, Markdown export and import, as the web app's `backup.ts`, `importNotes.ts` and `markdownIn.ts`. */
object Backup {
    const val FORMAT = "notes-app-backup"

    class BackupError(message: String) : Exception(message)

    fun cardJson(c: Card): JsonObject = JsonObject(
        c.payload + mapOf(
            "id" to j(c.id), "vaultId" to j(c.vaultId), "updatedAt" to j(c.updatedAt), "deleted" to j(c.deleted), "seq" to j(c.seq),
            "createdAt" to (c.payload["createdAt"] ?: j(c.createdAt)),
        ),
    )

    fun make(vaults: List<Vault>, cards: List<Card>, now: Long = System.currentTimeMillis()): String = jobj(
        "format" to j(FORMAT), "version" to j(1), "exportedAt" to j(Instant.ofEpochMilli(now).toString()),
        "vaults" to jarr(vaults.map { json.encodeToJsonElement(Vault.serializer(), it) }), "cards" to jarr(cards.map(::cardJson)),
    ).sortedText()

    private const val MAX_ZIP_FILES = 5_000
    private const val MAX_ZIP_FILE_BYTES = 10 * 1024 * 1024
    private const val MAX_ZIP_TOTAL_BYTES = 100L * 1024 * 1024

    private fun isCard(c: JsonObject): Boolean {
        val type = c["type"].str?.let { t -> CardType.entries.firstOrNull { it.name == t } } ?: return false
        val upd = c["updatedAt"].double
        val crt = c["createdAt"].double
        if (c["id"].str.isNullOrEmpty() || c["vaultId"].str == null || upd == null || !upd.isFinite() || crt == null || !crt.isFinite()) return false
        if (c["title"].str == null || c["content"]["type"].str != "doc" || c["tags"].arr?.all { it.str != null } != true) return false
        if (c["deleted"] != null && c["deleted"].bool == null) return false
        return when (type) {
            CardType.todo -> c["status"].str in setOf("open", "done") && (c["due"].isNull || DateKey.isKey(c["due"].str))
            CardType.tag -> c["pinned"].bool != null
            CardType.note -> true
        }
    }

    fun parse(text: String): List<Card> {
        val root = parseJson(text)?.obj ?: throw BackupError("That file is not valid JSON.")
        if (root["format"].str != FORMAT) throw BackupError("That file is not a backup from this app.")
        if (root["version"].long != 1L) throw BackupError("This backup uses a version this app can't read.")
        root["vaults"]?.let { vEl ->
            val vArr = vEl.arr ?: throw BackupError("That backup is damaged: its spaces list is invalid.")
            for (item in vArr) {
                val vo = item.obj ?: throw BackupError("That backup is damaged: a space entry is invalid.")
                if (vo["id"].str.isNullOrEmpty() || vo["name"].str == null) throw BackupError("That backup is damaged: a space is missing required fields.")
            }
        }
        val list = root["cards"].arr ?: throw BackupError("That backup is damaged: some cards are missing required fields.")
        return list.map { v ->
            val o = modernPayload(v.obj ?: throw BackupError("That backup is damaged: some cards are missing required fields."))
            if (!isCard(o)) throw BackupError("That backup is damaged: some cards are missing required fields.")
            val updatedAt = o["updatedAt"].long ?: o["updatedAt"].double!!.toLong()
            Card(o["id"].str!!, o["vaultId"].str!!, updatedAt, o["deleted"].bool ?: false, 0, JsonObject(o - setOf("id", "vaultId", "updatedAt", "deleted", "seq")))
        }
    }

    data class File(val path: String, val text: String)

    private val SAFE_NAME_INVALID = Regex("""[/\\:*?"<>|\x00-\x1f]""")
    private val SPACES = Regex("\\s+")
    private val IMPORT_EXT = Regex("""(?i).*\.(md|markdown|mdown|txt)""")

    private fun safeName(title: String): String {
        val name = title.replace(SAFE_NAME_INVALID, " ").replace(SPACES, " ").trim().trimStart('.')
        return name.take(80).trim().ifEmpty { "Untitled" }
    }

    private fun yaml(s: String) = j(s).toString()

    fun markdownFiles(index: CardIndex): List<File> {
        val used = mutableSetOf<String>()
        val folder = mapOf(CardType.note to "notes", CardType.todo to "todos", CardType.tag to "tags")
        return index.live.map { card ->
            val base = safeName(card.title)
            var path = "${folder[card.type]}/$base.md"
            var n = 2
            while (path.lowercase() in used) path = "${folder[card.type]}/$base (${n++}).md"
            used.add(path.lowercase())
            val front = mutableListOf("id: ${card.id}", "type: ${card.type.name}", "title: ${yaml(card.title)}")
            if (card.template) front.add("template: true")
            if (card.type == CardType.todo) {
                front.add("status: ${if (card.isDone) "done" else "open"}")
                card.start?.let { front.add("start: $it") }
                card.due?.let { d -> front.add("due: $d"); card.dueTime?.let { front.add("time: \"$it\"") }; card.repeat?.let { front.add("repeat: ${it.word}") } }
            }
            val tags = index.resolveTags(card.tags)
            if (tags.isNotEmpty()) front.add("tags: [${tags.joinToString(", ") { yaml(it.title) }}]")
            front.add("created: ${Instant.ofEpochMilli(card.createdAt)}")
            front.add("updated: ${Instant.ofEpochMilli(card.updatedAt)}")
            val pages = card.turnPages.withIndex().joinToString("") { (i, p) -> "\n\n## Page ${i + 2}\n\n" + Markdown.from(p, index.titleOf) }
            val entries = if (card.isStack) index.stackEntries(card) else emptyList()
            val stacked = if (entries.isEmpty()) "" else "\n\n## In this stack\n\n" + entries.withIndex().joinToString("\n") { (i, e) -> "${i + 1}. [[${index.linkTitle(e.id, e.displayTitle)}]]" }
            File(path, "---\n${front.joinToString("\n")}\n---\n\n# ${card.title}\n\n${Markdown.from(card.content, index.titleOf)}$pages$stacked\n")
        }
    }

    fun zip(files: List<File>): ByteArray {
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { z -> for (f in files) { z.putNextEntry(ZipEntry(f.path)); z.write(f.text.toByteArray()); z.closeEntry() } }
        return out.toByteArray()
    }

    /** The Markdown and text files in a zip, hidden files and macOS's extras left out, capped against zip bombs. */
    fun filesFromZip(bytes: ByteArray): List<Pair<String, String>> {
        val out = mutableListOf<Pair<String, String>>()
        var entries = 0
        var totalBytes = 0L
        val buf = ByteArray(16 * 1024)
        ZipInputStream(ByteArrayInputStream(bytes)).use { z ->
            while (true) {
                val e = z.nextEntry ?: break
                if (++entries > MAX_ZIP_FILES) throw BackupError("That ZIP has too many files to import at once (max $MAX_ZIP_FILES).")
                val name = e.name
                val hidden = name.split("/").any { it.startsWith(".") || it == "__MACOSX" }
                if (!e.isDirectory && !hidden && IMPORT_EXT.matches(name)) {
                    val fileOut = ByteArrayOutputStream()
                    var fileBytes = 0
                    while (true) {
                        val n = z.read(buf)
                        if (n < 0) break
                        fileBytes += n
                        totalBytes += n
                        if (fileBytes > MAX_ZIP_FILE_BYTES || totalBytes > MAX_ZIP_TOTAL_BYTES) {
                            throw BackupError("That ZIP expands beyond the import size limit.")
                        }
                        fileOut.write(buf, 0, n)
                    }
                    out.add(name to fileOut.toByteArray().toString(Charsets.UTF_8))
                }
            }
        }
        return out
    }
}

/** Markdown, as AI apps and other notes apps write it, as card bodies; Markdown files as entries. */
object MarkdownImport {
    fun interface LinkResolver { fun resolve(title: String): Pair<String, String>? }

    private val inlinePattern = Regex(
        """\\([\\`*_~\[\]()#>!|-])|`([^`]+)`|\[\[([^\]\n]+?)\]\]|\[([^\]\n]+)\]\((https?://[^\s)]+|mailto:[^\s)]+)\)|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\|\|(?!\s)(.+?)\|\||\*(?!\s)(.+?)\*|(?<![\p{L}\p{N}])_(?!\s)(.+?)_(?![\p{L}\p{N}])""",
    )

    private fun withMark(nodes: List<JsonElement>, mark: JsonElement) = nodes.map { n ->
        if (Doc.type(n) != "text") n else (n as JsonObject).with("marks", jarr(n["marks"].arr.orEmpty() + mark))
    }

    private fun inline(text: String, resolve: LinkResolver): List<JsonElement> {
        val out = mutableListOf<JsonElement>()
        fun push(t: String) {
            if (t.isEmpty()) return
            val last = out.lastOrNull()
            if (last != null && Doc.type(last) == "text" && last["marks"] == null) out[out.size - 1] = (last as JsonObject).with("text", j((last["text"].str ?: "") + t))
            else out.add(jobj("type" to j("text"), "text" to j(t)))
        }
        var at = 0
        for (m in inlinePattern.findAll(text)) {
            push(text.substring(at, m.range.first))
            at = m.range.last + 1
            // Every group in inlinePattern matches at least one character, so an empty value means the group did not match.
            val g = m.groupValues
            when {
                g[1].isNotEmpty() -> push(g[1])
                g[2].isNotEmpty() -> out.add(jobj("type" to j("text"), "text" to j(g[2]), "marks" to jarr(listOf(jobj("type" to j("code"))))))
                g[3].isNotEmpty() -> {
                    val target = resolve.resolve(g[3].trim())
                    if (target != null) out.add(jobj("type" to j("cardLink"), "attrs" to jobj("id" to j(target.first), "label" to j(target.second)))) else push(m.value)
                }
                g[4].isNotEmpty() -> out += withMark(inline(g[4], resolve), jobj("type" to j("link"), "attrs" to jobj("href" to j(g[5]))))
                g[6].isNotEmpty() || g[7].isNotEmpty() -> out += withMark(inline(g[6].ifEmpty { g[7] }, resolve), jobj("type" to j("bold")))
                g[8].isNotEmpty() -> out += withMark(inline(g[8], resolve), jobj("type" to j("strike")))
                g[9].isNotEmpty() -> out += withMark(inline(g[9], resolve), jobj("type" to j("hidden")))
                else -> out += withMark(inline(g[10].ifEmpty { g[11] }, resolve), jobj("type" to j("italic")))
            }
        }
        push(text.substring(at))
        return out
    }

    private fun paragraph(lines: List<String>, resolve: LinkResolver): JsonElement {
        val content = mutableListOf<JsonElement>()
        lines.forEachIndexed { i, l -> if (i > 0) content.add(jobj("type" to j("hardBreak"))); content += inline(l.trim(), resolve) }
        return if (content.isEmpty()) jobj("type" to j("paragraph")) else jobj("type" to j("paragraph"), "content" to jarr(content))
    }

    private val listItem = Regex("""^(\s*)([-*+]|\d+[.)])\s+(.*)$""")
    private val taskBox = Regex("""^\[([ xX])\](?:\s+|$)""")
    private val photo = Regex("""^!\[([^\]]*)\]\(attachment:([\w-]{8,64})\)$""")
    private val file = Regex("""^\[([^\]]*)\]\(attachment:([\w-]{8,64})\)$""")
    private val rule = Regex("""^([-*_])(\s*\1){2,}$""")
    private val blockStartRx = Regex("""^(```|~~~|#{1,6}\s|>)""")
    private val fenceRx = Regex("""^(```|~~~)\s*([\w+-]*)""")
    private val headingRx = Regex("""^(#{1,6})\s+(.*?)\s*#*$""")
    private val quotePrefixRx = Regex("""^>\s?""")
    private val fmItemRx = Regex("""\s*-\s+(.*)""")
    private val fmPairRx = Regex("""([\w-]+)\s*:\s*(.*)""")
    private val fmListRx = Regex("""\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]+)""")
    private val mdExtRx = Regex("""(?i)\.(md|markdown|mdown|txt)$""")
    private val h1Rx = Regex("""#\s+(.*?)\s*#*""")
    private val pageBreakRx = Regex("""(?i)##\s+Page\s+(\d+)""")
    private val tagSplitRx = Regex("""[,\s]+""")
    private val doneStatusRx = Regex("(?i)done|completed|closed")
    private fun indentOf(line: String) = line.takeWhile { it == ' ' || it == '\t' }.sumOf { if (it == '\t') 2 else 1 as Int }
    private fun startsBlock(line: String): Boolean {
        val t = line.trim()
        return blockStartRx.containsMatchIn(t) || photo.matches(t) || file.matches(t) || listItem.matches(line) || rule.matches(t)
    }

    private fun blocks(lines: List<String>, resolve: LinkResolver): List<JsonElement> {
        val out = mutableListOf<JsonElement>()
        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            val t = line.trim()
            if (t.isEmpty()) { i++; continue }
            val fence = fenceRx.find(t)
            if (fence != null) {
                val body = mutableListOf<String>()
                i++
                while (i < lines.size && !lines[i].trim().startsWith(fence.groupValues[1])) body.add(lines[i++])
                i++
                val text = body.joinToString("\n")
                var node = jobj("type" to j("codeBlock"), "attrs" to jobj("language" to j(fence.groupValues[2].ifEmpty { null })))
                if (text.isNotEmpty()) node = node.with("content", jarr(listOf(jobj("type" to j("text"), "text" to j(text)))))
                out.add(node)
                continue
            }
            val heading = headingRx.matchEntire(t)
            if (heading != null) {
                val content = inline(heading.groupValues[2], resolve)
                var node = jobj("type" to j("heading"), "attrs" to jobj("level" to j(minOf(heading.groupValues[1].length, 3))))
                if (content.isNotEmpty()) node = node.with("content", jarr(content))
                out.add(node); i++; continue
            }
            val photoMatch = photo.matchEntire(t)
            if (photoMatch != null) {
                val attrs = jobj("id" to j(photoMatch.groupValues[2]), "alt" to j(photoMatch.groupValues[1].ifEmpty { null }))
                out.add(jobj("type" to j("photo"), "attrs" to attrs)); i++; continue
            }
            val fileMatch = file.matchEntire(t)
            if (fileMatch != null) {
                val attrs = jobj("id" to j(fileMatch.groupValues[2]), "name" to j(fileMatch.groupValues[1].ifEmpty { "File" }), "mime" to JsonNull, "size" to JsonNull)
                out.add(jobj("type" to j("file"), "attrs" to attrs)); i++; continue
            }
            if (rule.matches(t)) { out.add(jobj("type" to j("horizontalRule"))); i++; continue }
            if (t.startsWith(">")) {
                val quoted = mutableListOf<String>()
                while (i < lines.size && lines[i].trim().startsWith(">")) quoted.add(lines[i++].trim().replace(quotePrefixRx, ""))
                out.add(jobj("type" to j("blockquote"), "content" to jarr(blocksOrEmpty(quoted, resolve))))
                continue
            }
            if (listItem.matches(line)) {
                val (list, next) = parseList(lines, i, resolve)
                out.add(list); i = next; continue
            }
            val para = mutableListOf<String>()
            while (i < lines.size && lines[i].isNotBlank() && !startsBlock(lines[i])) para.add(lines[i++])
            if (para.isEmpty()) para.add(lines[i++])
            out.add(paragraph(para, resolve))
        }
        return out
    }

    private fun blocksOrEmpty(lines: List<String>, resolve: LinkResolver) = blocks(lines, resolve).ifEmpty { listOf(jobj("type" to j("paragraph"))) }

    private fun parseList(lines: List<String>, start: Int, resolve: LinkResolver): Pair<JsonElement, Int> {
        val first = listItem.matchEntire(lines[start])!!
        val base = indentOf(lines[start])
        val ordered = first.groupValues[2].any(Char::isDigit)
        val items = mutableListOf<JsonElement>()
        val boxes = mutableListOf<Boolean?>()
        var i = start
        while (i < lines.size) {
            val m = listItem.matchEntire(lines[i]) ?: break
            if (indentOf(lines[i]) != base || m.groupValues[2].any(Char::isDigit) != ordered) break
            val rest = m.groupValues[3]
            val box = if (ordered) null else taskBox.find(rest)
            boxes.add(box?.let { it.groupValues[1] != " " })
            val body = mutableListOf(box?.let { rest.substring(it.range.last + 1) } ?: rest)
            i++
            while (i < lines.size) {
                val l = lines[i]
                if (l.isBlank()) {
                    if (i + 1 < lines.size && lines[i + 1].isNotBlank() && indentOf(lines[i + 1]) > base) { body.add(""); i++; continue }
                    break
                }
                if (indentOf(l) > base) body.add(l.drop(minOf(l.takeWhile { it == ' ' || it == '\t' }.length, base + 2)))
                else if (!startsBlock(l) && !listItem.matches(l)) body.add(l) else break
                i++
            }
            items.add(jobj("type" to j("listItem"), "content" to jarr(blocksOrEmpty(body, resolve))))
        }
        if (!ordered && boxes.all { it != null }) {
            return jobj("type" to j("taskList"), "content" to jarr(items.mapIndexed { n, it -> jobj("type" to j("taskItem"), "attrs" to jobj("checked" to j(boxes[n]!!)), "content" to it["content"]) })) to i
        }
        val startAt = if (ordered) first.groupValues[2].filter(Char::isDigit).toIntOrNull() ?: 1 else 1
        var list = jobj("type" to j(if (ordered) "orderedList" else "bulletList"), "content" to jarr(items))
        if (ordered && startAt != 1) list = list.with("attrs", jobj("start" to j(startAt)))
        return list to i
    }

    fun doc(markdown: String, resolve: LinkResolver = LinkResolver { null }): JsonElement {
        val content = blocks(markdown.replace("\r\n", "\n").replace("\r", "\n").split("\n"), resolve)
        return Doc.of(content)
    }

    private fun scalar(raw: String): String {
        val v = raw.trim()
        if (v.length > 1 && v.startsWith("\"") && v.endsWith("\"")) return parseJson(v).str ?: v.substring(1, v.length - 1)
        if (v.length > 1 && v.startsWith("'") && v.endsWith("'")) return v.substring(1, v.length - 1).replace("''", "'")
        return v
    }

    private fun splitFrontMatter(text: String): Pair<Map<String, List<String>>, String> {
        val src = text.removePrefix("﻿").replace("\r\n", "\n")
        val lines = src.split("\n")
        if (lines.firstOrNull()?.trim() != "---") return emptyMap<String, List<String>>() to src
        val end = (1 until lines.size).firstOrNull { lines[it].trim() == "---" || lines[it].trim() == "..." } ?: return emptyMap<String, List<String>>() to src
        val fields = mutableMapOf<String, MutableList<String>>()
        var listKey: String? = null
        for (line in lines.subList(1, end)) {
            val item = fmItemRx.matchEntire(line)
            val itemKey = listKey
            if (item != null && itemKey != null) { fields.getOrPut(itemKey) { mutableListOf() }.add(scalar(item.groupValues[1])); continue }
            val pair = fmPairRx.matchEntire(line) ?: continue
            val key = pair.groupValues[1].lowercase()
            val value = pair.groupValues[2].trim()
            listKey = null
            if (value.isEmpty()) { fields[key] = mutableListOf(); listKey = key }
            else if (value.startsWith("[") && value.endsWith("]")) {
                fields[key] = fmListRx.findAll(value.substring(1, value.length - 1)).map { scalar(it.groupValues[1]) }.filter { it.isNotEmpty() }.toMutableList()
            } else fields[key] = mutableListOf(scalar(value))
        }
        return fields to lines.drop(end + 1).joinToString("\n")
    }

    private fun baseName(path: String) = path.substringAfterLast('/').replace(mdExtRx, "")

    /** Files as entries, one per file, titled by front matter, a first heading or the file's name. */
    fun entries(files: List<Pair<String, String>>, now: Long = System.currentTimeMillis()): List<Entry> {
        data class P(val path: String, val fields: Map<String, List<String>>, val named: String?, val title: String, val text: String, val id: String)
        val parsed = files.map { (name, text) ->
            val (fields, body) = splitFrontMatter(text)
            val lines = body.split("\n")
            val first = lines.indexOfFirst { it.isNotBlank() }
            val m = if (first >= 0) h1Rx.matchEntire(lines[first].trim()) else null
            val heading = m?.groupValues?.get(1)?.trim()
            val rest = if (m != null) lines.drop(first + 1).joinToString("\n") else body
            val named = fields["title"]?.firstOrNull()?.takeIf { it.isNotBlank() } ?: heading
            val title = named ?: baseName(name)
            P(name, fields, named, title, if (heading != null && heading != title) body else rest, java.util.UUID.randomUUID().toString())
        }
        val byName = mutableMapOf<String, Pair<String, String>>()
        for (p in parsed) for (k in listOf(baseName(p.path), p.title)) byName[k.lowercase()] = p.id to p.title
        val resolve = LinkResolver { raw -> byName[raw.substringBefore('|').substringBefore('#').trim().lowercase()] }
        val out = mutableListOf<Entry>()
        for (p in parsed) {
            val type = p.fields["type"]?.firstOrNull()?.lowercase()
            if (type == "tag") continue
            var own = p.text
            if (p.fields["id"] != null) own = own.substringBefore("\n## In this stack\n")
            val parts = mutableListOf(mutableListOf<String>())
            for (line in own.split("\n")) {
                val m = pageBreakRx.matchEntire(line.trim())
                if (m != null && m.groupValues[1].toIntOrNull() == parts.size + 1) parts.add(mutableListOf()) else parts.last().add(line)
            }
            val content = doc(parts[0].joinToString("\n"), resolve)
            val pages = parts.drop(1).map { doc(it.joinToString("\n"), resolve) }.filterNot(Doc::isBlank)
            if (p.named.isNullOrBlank() && Doc.isBlank(content) && pages.isEmpty()) continue
            val tags = p.fields["tags"].orEmpty().flatMap { it.split(tagSplitRx) }.map { it.trim().removePrefix("#").trim() }.filter { it.isNotEmpty() }.distinct()
            var e = Entry(if (type == "todo") Entry.Kind.todo else Entry.Kind.note, title = p.title.trim(), content = content, tags = tags, id = p.id, pages = pages)
            (p.fields["created"] ?: p.fields["date"])?.firstOrNull()?.let { c ->
                val at = if (DateKey.isKey(c)) DateKey.parse(c)!!.atTime(12, 0).atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli() else runCatching { Instant.parse(c).toEpochMilli() }.getOrNull()
                if (at != null) e = e.copy(createdAt = minOf(at, now))
            }
            if (p.fields["template"]?.firstOrNull() == "true") e = e.copy(template = true)
            if (e.kind == Entry.Kind.todo) {
                p.fields["due"]?.firstOrNull()?.takeIf(DateKey::isKey)?.let { d ->
                    e = e.copy(due = d, dueTime = p.fields["time"]?.firstOrNull()?.takeIf(TimeKey::isKey), repeat = parseRepeat(p.fields["repeat"]?.firstOrNull() ?: ""))
                }
                p.fields["start"]?.firstOrNull()?.takeIf { start -> DateKey.isKey(start) && e.due.let { due -> due == null || start <= due } }?.let { e = e.copy(start = it) }
                if (doneStatusRx.matches(p.fields["status"]?.firstOrNull() ?: "") || p.fields["done"]?.firstOrNull() == "true") e = e.copy(done = true)
            }
            out.add(e)
        }
        return out
    }
}
