package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import java.net.URI
import java.net.URLDecoder
import java.security.MessageDigest
import java.time.Instant
import kotlin.math.abs

/**
 * Pure cross-platform parsers, deterministic IDs, and multi-device link reconcilers for Google Keep, Day One,
 * Notion API blocks, Google Photos Picker, Notion/Obsidian Markdown embeds, and Telegram/Notion synced links.
 * Every SHA-256 ID formula matches the web client byte-for-byte.
 */
object ExternalImporters {
    private fun shaHex(input: String, bytes: Int): String =
        MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
            .copyOf(bytes)
            .joinToString("") { "%02x".format(it) }

    // ------------------------------------------------------------------
    // 1. Google Keep Takeout JSON
    // ------------------------------------------------------------------

    data class KeepAttachment(val filePath: String, val mimetype: String)

    data class ParsedKeepNote(
        val title: String,
        val content: JsonElement,
        val tags: List<String>,
        val color: String? = null,
        val pinnedAt: Long? = null,
        val archived: Boolean = false,
        val trashed: Boolean = false,
        val createdAt: Long,
        val editedAt: Long? = null,
        val attachments: List<KeepAttachment> = emptyList(),
        val dedupSeed: String,
    )

    private val KEEP_COLOR_MAP = mapOf(
        "RED" to "red", "CORAL" to "red",
        "ORANGE" to "orange", "PEACH" to "orange", "BROWN" to "orange", "CLAY" to "orange",
        "YELLOW" to "yellow", "SAND" to "yellow",
        "GREEN" to "green", "SAGE" to "green", "MINT" to "green",
        "TEAL" to "blue", "BLUE" to "blue", "CERULEAN" to "blue", "FOG" to "blue", "STORM" to "blue", "DARKBLUE" to "blue", "DARK_BLUE" to "blue",
        "PURPLE" to "purple", "DUSK" to "purple",
        "PINK" to "pink", "BLOSSOM" to "pink",
        "GRAY" to "gray", "GREY" to "gray", "CHALK" to "gray",
    )

    fun mapKeepColor(raw: String?): String? = raw?.trim()?.uppercase()?.let { KEEP_COLOR_MAP[it] }

    fun isKeepNoteJson(el: JsonElement): Boolean {
        val obj = el.obj ?: return false
        return ("textContent" in obj || "listContent" in obj) &&
            ("isTrashed" in obj || "isPinned" in obj || "userEditedTimestampUsec" in obj || "createdTimestampUsec" in obj)
    }

    fun parseKeepNote(el: JsonElement, now: Long = System.currentTimeMillis()): ParsedKeepNote? {
        val obj = el.obj ?: return null
        if (!isKeepNoteJson(obj)) return null
        val title = obj["title"].str?.trim().orEmpty()
        val textContent = obj["textContent"].str?.trim().orEmpty()

        val listItems = obj["listContent"].arr.orEmpty().mapNotNull { item ->
            val o = item.obj ?: return@mapNotNull null
            val text = o["text"].str?.trim().orEmpty()
            if (text.isEmpty()) null else (text to (o["isChecked"].bool == true))
        }
        val attachments = obj["attachments"].arr.orEmpty().mapNotNull { att ->
            val o = att.obj ?: return@mapNotNull null
            val path = o["filePath"].str?.trim().orEmpty()
            if (path.isEmpty()) null else KeepAttachment(path, o["mimetype"].str.orEmpty())
        }
        val annotationUrls = obj["annotations"].arr.orEmpty().mapNotNull { ann ->
            val url = ann.obj?.get("url").str?.trim().orEmpty()
            if (Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(url) && !textContent.contains(url)) url else null
        }

        if (title.isEmpty() && textContent.isEmpty() && listItems.isEmpty() && attachments.isEmpty() && annotationUrls.isEmpty()) return null

        val blocks = mutableListOf<JsonElement>()
        if (textContent.isNotEmpty()) blocks.addAll(Doc.fromText(textContent)["content"].arr.orEmpty())
        if (listItems.isNotEmpty()) {
            blocks.add(
                jobj(
                    "type" to j("taskList"),
                    "content" to jarr(
                        listItems.map { (text, checked) ->
                            jobj(
                                "type" to j("taskItem"),
                                "attrs" to jobj("checked" to j(checked)),
                                "content" to jarr(listOf(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(text))))))),
                            )
                        },
                    ),
                ),
            )
        }
        for (url in annotationUrls) {
            blocks.add(
                jobj(
                    "type" to j("paragraph"),
                    "content" to jarr(
                        listOf(
                            jobj(
                                "type" to j("text"),
                                "text" to j(url),
                                "marks" to jarr(listOf(jobj("type" to j("link"), "attrs" to jobj("href" to j(url))))),
                            ),
                        ),
                    ),
                ),
            )
        }

        val rawCreatedUsec = obj["createdTimestampUsec"].long?.takeIf { it > 0L } ?: 0L
        val editedUsec = obj["userEditedTimestampUsec"].long?.takeIf { it > 0L } ?: 0L
        val createdUsec = if (rawCreatedUsec > 0L) rawCreatedUsec else if (editedUsec > 0L) editedUsec else now * 1000L
        val createdAt = minOf(createdUsec / 1000L, now)
        val editedAt = if (editedUsec > createdUsec) minOf(editedUsec / 1000L, now) else null

        val tags = obj["labels"].arr.orEmpty()
            .mapNotNull { it.obj?.get("name").str?.trim()?.takeIf(String::isNotEmpty) }
            .distinct()
        val color = mapKeepColor(obj["color"].str)
        val pinnedAt = if (obj["isPinned"].bool == true) createdAt else null
        val attSeed = attachments.joinToString("\n") { it.filePath }
        val dedupSeed = if (rawCreatedUsec > 0L) {
            "ts:$rawCreatedUsec\u0000$attSeed"
        } else {
            "content:$title\u0000$textContent\u0000${listItems.joinToString("\n") { it.first }}\u0000$attSeed"
        }

        return ParsedKeepNote(
            title = title,
            content = Doc.of(blocks),
            tags = tags,
            color = color,
            pinnedAt = pinnedAt,
            archived = obj["isArchived"].bool == true,
            trashed = obj["isTrashed"].bool == true,
            createdAt = createdAt,
            editedAt = editedAt,
            attachments = attachments,
            dedupSeed = dedupSeed,
        )
    }

    /** Deterministic ID matching Web's `keepCardId` (`keep-<24 hex>`). */
    fun keepCardId(vaultId: String, dedupSeed: String): String = "keep-${shaHex("keep:$vaultId\u0000$dedupSeed", 12)}"

    // ------------------------------------------------------------------
    // 2. Day One JSON
    // ------------------------------------------------------------------

    data class DayOneMediaRef(val kind: String, val md5: String, val ext: String)

    data class ParsedDayOneEntry(
        val uuid: String,
        val title: String,
        val content: JsonElement,
        val createdAt: Long,
        val editedAt: Long? = null,
        val tags: List<String> = emptyList(),
        val pinnedAt: Long? = null,
        val location: CardLocation? = null,
        val media: List<DayOneMediaRef> = emptyList(),
    )

    private val MOMENT_IMG = Regex("""!\[[^\]]*\]\(dayone-moment:/+[^)]+\)""", RegexOption.IGNORE_CASE)
    private val LEADING_H1 = Regex("""^#\s+([^\n]+)(?:\n+([\s\S]*))?$""")

    fun isDayOneJson(el: JsonElement): Boolean {
        val entries = el.obj?.get("entries").arr ?: return false
        val first = entries.firstOrNull()?.obj ?: return false
        return first["creationDate"].str != null && ("text" in first || "uuid" in first)
    }

    fun parseDayOneExport(el: JsonElement, now: Long = System.currentTimeMillis()): List<ParsedDayOneEntry> {
        if (!isDayOneJson(el)) return emptyList()
        val out = mutableListOf<ParsedDayOneEntry>()
        for (item in el.obj?.get("entries").arr.orEmpty()) {
            val e = item.obj ?: continue
            val createdMs = e["creationDate"].str?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() } ?: continue
            val createdAt = minOf(createdMs, now)
            val modifiedMs = e["modifiedDate"].str?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
            val editedAt = if (modifiedMs != null && modifiedMs > createdMs) minOf(modifiedMs, now) else null
            val rawText = e["text"].str.orEmpty()
            val cleaned = rawText.replace(MOMENT_IMG, "").replace("\\.", ".").trim()

            val media = mutableListOf<DayOneMediaRef>()
            for (p in e["photos"].arr.orEmpty()) {
                val md5 = p.obj?.get("md5").str?.takeIf(String::isNotEmpty) ?: continue
                media.add(DayOneMediaRef("photo", md5, p.obj?.get("type").str?.takeIf(String::isNotEmpty) ?: "jpeg"))
            }
            for (v in e["videos"].arr.orEmpty()) {
                val md5 = v.obj?.get("md5").str?.takeIf(String::isNotEmpty) ?: continue
                media.add(DayOneMediaRef("video", md5, v.obj?.get("type").str?.takeIf(String::isNotEmpty) ?: "mov"))
            }
            if (cleaned.isEmpty() && media.isEmpty()) continue

            var title = ""
            var body = cleaned
            val h1 = LEADING_H1.matchEntire(cleaned)
            if (h1 != null) {
                title = h1.groupValues[1].trim()
                body = h1.groupValues[2].trim()
            }
            val tags = e["tags"].arr.orEmpty().mapNotNull { it.str?.trim()?.takeIf(String::isNotEmpty) }.distinct()
            var location: CardLocation? = null
            e["location"].obj?.let { loc ->
                val lat = (loc["latitude"] as? JsonPrimitive)?.doubleOrNull
                val lng = (loc["longitude"] as? JsonPrimitive)?.doubleOrNull
                if (lat != null && lng != null && lat.isFinite() && lng.isFinite() && abs(lat) <= 90.0 && abs(lng) <= 180.0 && !(lat == 0.0 && lng == 0.0)) {
                    val label = listOf("placeName", "localityName", "administrativeArea", "country")
                        .mapNotNull { loc[it].str?.trim()?.takeIf(String::isNotEmpty) }
                        .take(2)
                        .joinToString(", ")
                        .takeIf(String::isNotEmpty)
                    location = CardLocation(lat, lng, label)
                }
            }
            val uuid = e["uuid"].str?.trim()?.takeIf(String::isNotEmpty) ?: "$createdAt-${out.size}"
            out.add(
                ParsedDayOneEntry(
                    uuid = uuid,
                    title = title,
                    content = MarkdownImport.doc(body),
                    createdAt = createdAt,
                    editedAt = editedAt,
                    tags = tags,
                    pinnedAt = if (e["starred"].bool == true) createdAt else null,
                    location = location,
                    media = media,
                ),
            )
        }
        return out
    }

    /** Deterministic ID matching Web's `dayOneCardId` (`do-<24 hex>`). */
    fun dayOneCardId(vaultId: String, uuid: String): String = "do-${shaHex("dayone:$vaultId\u0000$uuid", 12)}"

    // ------------------------------------------------------------------
    // 3. Notion API Block Tree -> TipTap Doc + IDs
    // ------------------------------------------------------------------

    data class NotionMediaRef(val url: String, val name: String, val kind: String)

    data class NotionDocResult(val content: JsonElement, val media: List<NotionMediaRef>)

    private fun richTextNodes(items: JsonArray?): List<JsonElement> {
        if (items == null) return emptyList()
        val out = mutableListOf<JsonElement>()
        for (raw in items) {
            val o = raw.obj ?: continue
            val text = o["plain_text"].str.orEmpty()
            if (text.isEmpty()) continue
            val ann = o["annotations"].obj
            val marks = mutableListOf<JsonElement>()
            // TipTap's `code` mark excludes all other marks.
            if (ann?.get("code").bool == true) {
                marks.add(jobj("type" to j("code")))
            } else {
                if (ann?.get("bold").bool == true) marks.add(jobj("type" to j("bold")))
                if (ann?.get("italic").bool == true) marks.add(jobj("type" to j("italic")))
                if (ann?.get("strikethrough").bool == true) marks.add(jobj("type" to j("strike")))
                val href = o["href"].str
                if (href != null && Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(href)) {
                    marks.add(jobj("type" to j("link"), "attrs" to jobj("href" to j(href))))
                }
            }
            out.add(if (marks.isEmpty()) jobj("type" to j("text"), "text" to j(text)) else jobj("type" to j("text"), "text" to j(text), "marks" to jarr(marks)))
        }
        return out
    }

    private fun plainOf(items: JsonArray?): String =
        items.orEmpty().joinToString("") { it.obj?.get("plain_text").str.orEmpty() }

    private fun extractFileUrl(payload: JsonObject?): Pair<String, String>? {
        if (payload == null) return null
        val type = payload["type"].str
        val url = when (type) {
            "file" -> payload["file"].obj?.get("url").str
            "external" -> payload["external"].obj?.get("url").str
            else -> null
        } ?: return null
        if (!Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(url)) return null
        val explicit = payload["name"].str?.trim()?.takeIf(String::isNotEmpty)
        val name = explicit ?: runCatching {
            URLDecoder.decode(URI(url).path.substringAfterLast('/').ifEmpty { "attachment" }, "UTF-8")
        }.getOrDefault("attachment")
        return url to name
    }

    private fun collectNotionBlocks(list: List<JsonObject>, media: MutableList<NotionMediaRef>): List<JsonElement> {
        val nodes = mutableListOf<JsonElement>()
        var i = 0
        while (i < list.size) {
            val b = list[i]
            val type = b["type"].str.orEmpty()
            val payload = b[type].obj

            if (type == "bulleted_list_item" || type == "numbered_list_item" || type == "to_do") {
                val listType = when (type) {
                    "bulleted_list_item" -> "bulletList"
                    "numbered_list_item" -> "orderedList"
                    else -> "taskList"
                }
                val items = mutableListOf<JsonElement>()
                while (i < list.size && list[i]["type"].str == type) {
                    val cur = list[i]
                    val p = cur[type].obj
                    val inline = richTextNodes(p?.get("rich_text").arr)
                    val itemContent = mutableListOf<JsonElement>(
                        if (inline.isNotEmpty()) jobj("type" to j("paragraph"), "content" to jarr(inline)) else jobj("type" to j("paragraph")),
                    )
                    val children = cur["children"].arr?.mapNotNull { it.obj }.orEmpty()
                    if (children.isNotEmpty()) itemContent.addAll(collectNotionBlocks(children, media))
                    if (type == "to_do") {
                        items.add(jobj("type" to j("taskItem"), "attrs" to jobj("checked" to j(p?.get("checked").bool == true)), "content" to jarr(itemContent)))
                    } else {
                        items.add(jobj("type" to j("listItem"), "content" to jarr(itemContent)))
                    }
                    i++
                }
                nodes.add(jobj("type" to j(listType), "content" to jarr(items)))
                continue
            }

            when (type) {
                "paragraph", "toggle" -> {
                    val inline = richTextNodes(payload?.get("rich_text").arr)
                    if (inline.isNotEmpty()) nodes.add(jobj("type" to j("paragraph"), "content" to jarr(inline)))
                }
                "heading_1", "heading_2", "heading_3" -> {
                    val inline = richTextNodes(payload?.get("rich_text").arr)
                    val level = if (type == "heading_1") 2 else 3
                    if (inline.isNotEmpty()) nodes.add(jobj("type" to j("heading"), "attrs" to jobj("level" to j(level)), "content" to jarr(inline)))
                }
                "quote", "callout" -> {
                    val inline = richTextNodes(payload?.get("rich_text").arr)
                    val emoji = payload?.get("icon").obj?.get("emoji").str?.takeIf(String::isNotEmpty)
                    val lead = if (emoji != null) listOf(jobj("type" to j("text"), "text" to j("$emoji "))) + inline else inline
                    if (lead.isNotEmpty()) nodes.add(jobj("type" to j("blockquote"), "content" to jarr(listOf(jobj("type" to j("paragraph"), "content" to jarr(lead))))))
                }
                "code" -> {
                    val code = plainOf(payload?.get("rich_text").arr)
                    val lang = payload?.get("language").str?.takeIf { it.isNotEmpty() && it != "plain text" }
                    val fields = mutableMapOf<String, JsonElement>("type" to j("codeBlock"))
                    if (lang != null) fields["attrs"] = jobj("language" to j(lang))
                    if (code.isNotEmpty()) fields["content"] = jarr(listOf(jobj("type" to j("text"), "text" to j(code))))
                    nodes.add(JsonObject(fields))
                }
                "equation" -> {
                    val expr = payload?.get("expression").str?.trim().orEmpty()
                    if (expr.isNotEmpty()) nodes.add(jobj("type" to j("codeBlock"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(expr))))))
                }
                "table_row" -> {
                    val text = payload?.get("cells").arr.orEmpty().joinToString(" | ") { plainOf(it.arr).trim() }.trim()
                    if (text.isNotEmpty()) nodes.add(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(text))))))
                }
                "child_page", "child_database" -> {
                    val title = payload?.get("title").str?.trim().orEmpty()
                    if (title.isNotEmpty()) nodes.add(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(title))))))
                }
                "divider" -> nodes.add(jobj("type" to j("horizontalRule")))
                "bookmark", "embed", "link_preview" -> {
                    val url = payload?.get("url").str.orEmpty()
                    if (Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(url)) {
                        nodes.add(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(url), "marks" to jarr(listOf(jobj("type" to j("link"), "attrs" to jobj("href" to j(url))))))))))
                    }
                }
                "image", "video", "audio", "file", "pdf" -> {
                    extractFileUrl(payload)?.let { (url, name) ->
                        val kind = when (type) {
                            "image" -> "photo"
                            "video" -> "video"
                            "audio" -> "audio"
                            else -> "file"
                        }
                        media.add(NotionMediaRef(url, name, kind))
                    }
                    val caption = richTextNodes(payload?.get("caption").arr)
                    if (caption.isNotEmpty()) nodes.add(jobj("type" to j("paragraph"), "content" to jarr(caption)))
                }
                else -> {
                    val inline = richTextNodes(payload?.get("rich_text").arr)
                    if (inline.isNotEmpty()) nodes.add(jobj("type" to j("paragraph"), "content" to jarr(inline)))
                }
            }

            val children = b["children"].arr?.mapNotNull { it.obj }.orEmpty()
            if (children.isNotEmpty()) nodes.addAll(collectNotionBlocks(children, media))
            i++
        }
        return nodes
    }

    fun notionBlocksToDoc(blocks: List<JsonObject>): NotionDocResult {
        val media = mutableListOf<NotionMediaRef>()
        val nodes = collectNotionBlocks(blocks, media)
        return NotionDocResult(Doc.of(nodes), media)
    }

    /** Deterministic ID matching Web's `notionCardId` (`ntn-<24 hex>`). */
    fun notionCardId(vaultId: String, notionPageId: String): String {
        val clean = notionPageId.replace("-", "").lowercase()
        return "ntn-${shaHex("notion:$vaultId\u0000$clean", 12)}"
    }

    /** Deterministic attachment ID matching Web's `notionAttachmentId` (`ntnatt-<20 hex>`). */
    fun notionAttachmentId(vaultId: String, notionPageId: String, mediaIndex: Int, mediaName: String): String {
        val clean = notionPageId.replace("-", "").lowercase()
        return "ntnatt-${shaHex("notion-att:$vaultId\u0000$clean\u0000$mediaIndex\u0000${mediaName.lowercase()}", 10)}"
    }

    // ------------------------------------------------------------------
    // 4. Google Photos Picker Deterministic IDs
    // ------------------------------------------------------------------

    /** Deterministic card ID matching Web's `googlePhotoCardId` (`gp-<24 hex>`). */
    fun googlePhotoCardId(vaultId: String, itemId: String): String = "gp-${shaHex("gphotos:$vaultId\u0000$itemId", 12)}"

    /** Deterministic attachment ID matching Web's `googlePhotoAttachmentId` (`gpatt-<20 hex>`). */
    fun googlePhotoAttachmentId(vaultId: String, itemId: String): String = "gpatt-${shaHex("gphotos-att:$vaultId\u0000$itemId", 10)}"

    // ------------------------------------------------------------------
    // 5. Smart Notion / Obsidian Markdown Helpers
    // ------------------------------------------------------------------

    private val NOTION_UUID_SUFFIX = Regex("""\s+[0-9a-f]{32}$""", RegexOption.IGNORE_CASE)
    private val NOTION_PATH_UUID = Regex("""\s+[0-9a-f]{32}(?:\.[^.]+)?$""", RegexOption.IGNORE_CASE)
    private val URI_SCHEME = Regex("""^[a-z][a-z0-9+.-]*:""", RegexOption.IGNORE_CASE)
    private val WIKI_EMBED = Regex("""!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]""")
    private val MD_EXT = Regex("""\.(md|markdown|mdown|txt)$""", RegexOption.IGNORE_CASE)

    fun stripNotionUuid(name: String): String = name.replace(NOTION_UUID_SUFFIX, "").trim().ifEmpty { name }

    fun hasNotionUuid(path: String): Boolean =
        path.replace('\\', '/').split('/').any { NOTION_PATH_UUID.containsMatchIn(it) }

    data class LocalMediaRef(val raw: String, val resolved: String, val basename: String)

    fun extractLocalMediaRefs(
        markdown: String,
        filePath: String,
        hasFile: ((LocalMediaRef) -> Boolean)? = null,
    ): Pair<String, List<LocalMediaRef>> {
        val dir = filePath.replace('\\', '/').substringBeforeLast('/', "")
        val refs = mutableListOf<LocalMediaRef>()

        fun resolveRef(rawTarget: String): LocalMediaRef? {
            var decoded = rawTarget.trim().removePrefix("<").removeSuffix(">")
            decoded = runCatching { URLDecoder.decode(decoded, "UTF-8") }.getOrDefault(decoded)
            decoded = decoded.substringBefore('#').substringBefore('?').replace('\\', '/').removePrefix("./")
            if (decoded.isEmpty() || URI_SCHEME.containsMatchIn(decoded)) return null
            val joined = if (dir.isNotEmpty()) "$dir/$decoded" else decoded
            val stack = ArrayDeque<String>()
            for (part in joined.split('/')) {
                when (part) {
                    "", "." -> Unit
                    ".." -> if (stack.isNotEmpty()) stack.removeLast()
                    else -> stack.addLast(part)
                }
            }
            val resolved = stack.joinToString("/")
            val basename = stack.lastOrNull() ?: decoded
            return LocalMediaRef(rawTarget, resolved, basename)
        }

        fun stripTitle(raw: String): String {
            val t = raw.trim()
            if (t.startsWith("<")) {
                val close = t.indexOf('>')
                if (close > 0) return t.substring(1, close).trim()
            }
            val m = Regex("""^(.*?)\s+(?:"[^"]*"|'[^']*')\s*$""").matchEntire(t)
            return (m?.groupValues?.get(1) ?: t).trim()
        }

        fun replaceMdEmbeds(segment: String): String {
            val out = StringBuilder()
            var i = 0
            while (i < segment.length) {
                val start = segment.indexOf("![", i)
                if (start < 0) { out.append(segment, i, segment.length); break }
                val altEnd = segment.indexOf("](", start + 2)
                if (altEnd < 0) { out.append(segment, i, segment.length); break }
                var depth = 1
                var j = altEnd + 2
                while (j < segment.length && depth > 0) {
                    val ch = segment[j]
                    if (ch == '\\' && j + 1 < segment.length) { j += 2; continue }
                    if (ch == '(') depth++ else if (ch == ')') depth--
                    j++
                }
                if (depth != 0) { out.append(segment, i, altEnd + 2); i = altEnd + 2; continue }
                out.append(segment, i, start)
                val whole = segment.substring(start, j)
                val target = stripTitle(segment.substring(altEnd + 2, j - 1))
                val found = resolveRef(target)
                if (found != null && (hasFile == null || hasFile(found))) refs.add(found)
                else out.append(whole)
                i = j
            }
            return out.toString()
        }

        fun processProse(segment: String): String {
            val step1 = replaceMdEmbeds(segment)
            return WIKI_EMBED.replace(step1) { m ->
                val target = m.groupValues[1].trim()
                if (!Regex("""\.[a-z0-9]{2,6}$""", RegexOption.IGNORE_CASE).containsMatchIn(target) || MD_EXT.containsMatchIn(target)) {
                    m.value
                } else {
                    val found = resolveRef(target)
                    if (found != null && (hasFile == null || hasFile(found))) { refs.add(found); "" } else m.value
                }
            }
        }

        val lines = markdown.split('\n')
        var fence: String? = null
        val inlineCode = Regex("""(`+[^`]*`+)|([^`]+)""")
        val outLines = lines.map { line ->
            val trimmed = line.trimStart()
            if (fence == null) {
                val open = Regex("""^(```+|~~~+)""").find(trimmed)
                if (open != null) { fence = open.groupValues[1]; return@map line }
            } else {
                if (trimmed.startsWith(fence!!) && trimmed.removePrefix(fence!!).trim().isEmpty()) fence = null
                return@map line
            }
            inlineCode.replace(line) { m ->
                if (m.groupValues[1].isNotEmpty()) m.value else processProse(m.groupValues[2])
            }
        }
        return outLines.joinToString("\n") to refs
    }

    // ------------------------------------------------------------------
    // 6. Cross-Device Linked Source Reconcilers (Telegram & Notion)
    // ------------------------------------------------------------------

    @Serializable
    data class LinkedNotionSource(
        val id: String,
        val type: String = "page",
        val title: String,
        val vaultId: String,
        val lastSyncedAt: Long = 0L,
        val updatedAt: Long = 0L,
    )

    data class NotionReconcileResult(
        val next: List<LinkedNotionSource>,
        val changed: Boolean,
        val pushToServer: List<LinkedNotionSource>,
    )

    fun reconcileNotionLinks(local: List<LinkedNotionSource>, remote: List<SyncedIntegrationLink>): NotionReconcileResult {
        val byId = LinkedHashMap<String, LinkedNotionSource>()
        for (l in local) byId[l.id] = l
        val remoteIds = remote.map { it.sourceId }.toSet()
        var changed = false

        for (r in remote) {
            val cur = byId[r.sourceId]
            if (r.deleted) {
                if (cur != null && r.updatedAt > maxOf(cur.updatedAt, cur.lastSyncedAt)) {
                    byId.remove(r.sourceId)
                    changed = true
                }
                continue
            }
            val rType = if (r.sourceType == "database") "database" else "page"
            if (cur == null) {
                byId[r.sourceId] = LinkedNotionSource(r.sourceId, rType, r.title, r.vaultId, r.lastSyncedAt, r.updatedAt)
                changed = true
            } else {
                val mergedLast = maxOf(cur.lastSyncedAt, r.lastSyncedAt)
                val mergedUpdated = maxOf(cur.updatedAt, r.updatedAt)
                val nextTitle = if (r.updatedAt >= cur.updatedAt && r.title.isNotEmpty()) r.title else cur.title
                val nextVault = if (r.updatedAt >= cur.updatedAt && r.vaultId.isNotEmpty()) r.vaultId else cur.vaultId
                if (mergedLast != cur.lastSyncedAt || nextTitle != cur.title || nextVault != cur.vaultId || mergedUpdated != cur.updatedAt) {
                    byId[r.sourceId] = cur.copy(type = rType, title = nextTitle, vaultId = nextVault, lastSyncedAt = mergedLast, updatedAt = mergedUpdated)
                    changed = true
                }
            }
        }
        val next = byId.values.sortedByDescending { maxOf(it.updatedAt, it.lastSyncedAt) }
        val push = next.filter { it.id !in remoteIds }
        return NotionReconcileResult(next, changed, push)
    }

    data class TelegramReconcileResult(
        val next: Map<String, TelegramLocalLink>,
        val changed: Boolean,
        val adoptedChatIds: List<String>,
        val pushToServer: List<TelegramLocalLink>,
    )

    fun reconcileTelegramLinks(
        local: Map<String, TelegramLocalLink>,
        remote: List<SyncedTelegramLink>,
        vaults: List<Vault>,
        cards: Collection<Card>,
        me: String,
    ): TelegramReconcileResult {
        val next = LinkedHashMap(local)
        val remoteIds = remote.map { it.chatId }.toSet()
        val adopted = mutableListOf<String>()
        var changed = false

        val maxMsgByVault = HashMap<String, Long>()
        for (c in cards) {
            if (c.deleted) continue
            val tg = c.telegram ?: continue
            val prev = maxMsgByVault[c.vaultId] ?: 0L
            if (tg.id > prev) maxMsgByVault[c.vaultId] = tg.id
        }

        for (r in remote) {
            val cur = next[r.chatId]
            if (r.deleted) {
                if (cur != null && r.updatedAt > cur.since) {
                    next.remove(r.chatId)
                    changed = true
                }
                continue
            }
            if (cur == null) {
                val vault = vaults.firstOrNull { !it.isWithheld && (it.id == r.vaultId || it.chat?.telegram?.chat == r.chatId) } ?: continue
                val last = maxMsgByVault[vault.id] ?: 0L
                val peerType = when {
                    r.peerId <= -1_000_000_000_000L -> "channel"
                    r.peerId < 0L -> "chat"
                    else -> "user"
                }
                next[r.chatId] = TelegramLocalLink(
                    chatId = r.chatId,
                    vaultId = vault.id,
                    mode = if (r.mode == "scroll") "scroll" else "all",
                    complete = last > 0L,
                    me = me,
                    peerType = peerType,
                    newestId = last,
                    since = r.since,
                )
                adopted.add(r.chatId)
                changed = true
            } else if (cur.mode != r.mode && r.updatedAt > cur.since) {
                next[r.chatId] = cur.copy(mode = if (r.mode == "scroll") "scroll" else "all")
                changed = true
            }
        }
        val push = next.values.filter { it.chatId !in remoteIds }
        return TelegramReconcileResult(next, changed, adopted, push)
    }
}
