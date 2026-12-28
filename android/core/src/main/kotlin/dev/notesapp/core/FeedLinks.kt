package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.net.URI
import java.net.URLDecoder

/**
 * A post's ordinary links, each shown once as its card where a line ends with it, as the web's `linkAddress.ts` and
 * `FeedReaderBody.tsx` have it.
 */
object FeedLinks {
    /** How many of a post's links become cards; the rest stay as they were written. */
    const val MAX_CARDS = 4

    /** Says who shared a link or where, not what it's to. */
    private val shareParam = Regex("""^(?:utm_\w+|fbclid|gclid|igsh|igshid|xmt|slof)$""", RegexOption.IGNORE_CASE)
    private val newHost = mapOf("threads.net" to "threads.com", "twitter.com" to "x.com")

    // Not `www.com` itself.
    private val hostPrefix = Regex("""^(?:www|m)\.(?=.+\.)""")

    private fun parse(url: String): URI? = runCatching { URI(URI(url.trim()).toASCIIString()) }.getOrNull()?.takeIf { it.host != null }

    private fun hostOf(u: URI): String = u.host.lowercase().replace(hostPrefix, "").let { newHost[it] ?: it }

    /** The port, if it isn't the scheme's own. */
    private fun portOf(u: URI): Int? = u.port.takeIf { it > 0 && it != if (u.scheme.equals("https", true)) 443 else 80 }

    /**
     * What two addresses of the same page have in common: without the scheme, `www.`, trailing slash and what a share
     * button adds, and with a site's old host as its new one. A `#hash` counts: it may be another section, or another page.
     */
    fun sameLinkKey(raw: String): String? {
        val u = PttFeeds.safeHttpUrl(raw)?.let(::parse) ?: return null
        val query = u.rawQuery.orEmpty().split('&').filter { it.isNotEmpty() && !shareParam.matches(it.substringBefore('=')) }.joinToString("&")
        return buildString {
            append(hostOf(u))
            portOf(u)?.let { append(":$it") }
            append(u.rawPath.orEmpty().trimEnd('/').ifEmpty { "/" })
            if (query.isNotEmpty()) append("?$query")
            u.rawFragment?.takeIf { it.isNotEmpty() }?.let { append("#$it") }
        }
    }

    /** Sites that give a sign-in page for what they won't show without an account. Elsewhere "Sign in" may be a song or a guide. */
    private val walled = setOf("threads.com", "instagram.com", "facebook.com", "x.com", "linkedin.com")

    /** "Log in" as a whole part of the title ("Threads • Log in"), or the whole of it ("Log into Facebook", "Log in to X / X"). */
    private val loginTitle = Regex(
        """(?:^|\s[-–—]\s|[•|·])\s*(?:(?:log[ -]?in|sign[ -]?in)(?: or sign[ -]?up)?|登入|登录)\s*(?:$|\s[-–—]\s|[•|·])|^(?:(?:log ?in|sign in) ?to|登入|登录)\s+[\p{L}\d]+(?:\s*[/|]\s*[\p{L}\d]+)?$""",
        RegexOption.IGNORE_CASE,
    )
    private val loginPath = Regex("""^/(?:(?:accounts?|users?|auth|session|i/flow)/)?(?:log|sign)[-_]?in(?:[/.]|$)""", RegexOption.IGNORE_CASE)
    private val wallPath = Regex("""^/(?:authwall|checkpoint)(?:[/.]|$)""", RegexOption.IGNORE_CASE)

    /** A link that got its site's sign-in or front page instead of what it's to, going by where it led and that page's title. */
    fun isLoginWall(asked: String, got: String, title: String? = null): Boolean {
        val from = parse(asked) ?: return false
        val to = parse(got) ?: return false
        val fromPath = from.rawPath.orEmpty()
        val toPath = to.rawPath.orEmpty().ifEmpty { "/" }
        if (hostOf(from) != hostOf(to) || loginPath.containsMatchIn(fromPath)) return false
        if (loginPath.containsMatchIn(toPath)) return true
        if (hostOf(to) in walled && (wallPath.containsMatchIn(toPath) || (!title.isNullOrEmpty() && loginTitle.containsMatchIn(title.trim())))) return true
        // One level down it may only be a tidier address, and `?p=123` is a page.
        val query = to.rawQuery.orEmpty()
        val front = toPath == "/" && (query.isEmpty() || query.split('&').any { it.substringBefore('=') == "error" })
        return front && fromPath.split('/').count { it.isNotEmpty() } > 1
    }

    /** Whether a link can be asked about for its preview: a public site at its usual port, and never short media. */
    fun isPreviewable(raw: String): Boolean {
        val u = PttFeeds.safeHttpUrl(raw)?.let(::parse) ?: return false
        return u.toString().length <= 2048 && portOf(u) == null && DcardParser.isPublicHostname(u.host) &&
            !ShortMediaLink.isHostedUrl(raw) && !ShortMediaLink.isDestructiveUrl(raw) && !ShortMediaLink.isShortMediaUrl(raw)
    }

    /**
     * The key of a link to show as a card, or null for one that can't be previewed or is to the post itself. Ask only for
     * one that doesn't show as something else (a photo, a video, a quoted post, short media).
     */
    fun cardKey(raw: String, selfUrl: String?): String? {
        if (!isPreviewable(raw)) return null
        val key = sameLinkKey(raw)
        if (key == null || selfUrl.isNullOrBlank()) return key
        val dcardId = DcardParser.parsePostUrl(raw)?.postId
        val toItself = key == sameLinkKey(selfUrl) || (dcardId != null && dcardId == DcardParser.parsePostUrl(selfUrl)?.postId)
        return key.takeUnless { toItself }
    }

    /** A web address in text. It stops before trailing punctuation or CJK punctuation. */
    private val urlInText = Regex("""\bhttps?://[^\s<>"'，。、；：！？（）【】「」『』《》]*[^\s<>"'.,;:!?)\]｝}，。、；：！？（）【】「」『』《》]""")

    /** Text cut into plain runs and web addresses (the second of a pair). */
    fun split(text: String): List<Pair<String, String?>> {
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

    /** A paragraph's lines, cut at line breaks of both kinds. */
    fun lines(children: List<JsonElement>): List<List<JsonElement>> {
        val out = mutableListOf(mutableListOf<JsonElement>())
        for (child in children) {
            val text = textIn(child)
            when {
                Doc.type(child) == "hardBreak" -> out.add(mutableListOf())
                text != null && (text.contains('\n') || text.contains('\r')) ->
                    text.split(Regex("\r\n?|\n")).forEachIndexed { i, part ->
                        if (i > 0) out.add(mutableListOf())
                        if (part.isNotEmpty()) out.last().add(withText(child, part))
                    }
                else -> out.last().add(child)
            }
        }
        return out
    }

    private fun textIn(node: JsonElement): String? = if (Doc.type(node) == "text") node["text"].str else null

    private fun withText(node: JsonElement, text: String): JsonElement = JsonObject(node.obj.orEmpty() + ("text" to j(text)))

    private fun hrefOf(node: JsonElement): String? =
        node["marks"].arr.orEmpty().firstOrNull { it["type"].str == "link" }?.get("attrs")?.get("href").str

    /** A line's words, with a mark where something that isn't text stands. */
    fun textOf(line: List<JsonElement>): String = line.joinToString("") { textIn(it) ?: if (Doc.type(it) == "text") "" else "\uFFFC" }

    private const val AFTER_ADDRESS = " \t\u3000.。,，;；!！"

    /**
     * Text without what may follow an address at the end of a line and go with it. Null after "…" or "..", as that
     * address was cut short. A bracket stays: its other half is before the address.
     */
    private fun untilAddress(text: String): String? {
        val kept = text.trimEnd { it in AFTER_ADDRESS }
        val rest = text.substring(kept.length)
        return if (rest.startsWith("..") || kept.endsWith("…")) null else kept
    }

    private val scheme = Regex("^https?://", RegexOption.IGNORE_CASE)
    private val www = Regex("""^www\.""", RegexOption.IGNORE_CASE)
    private val cutShort = Regex("""(?:…|\.{3})$""")

    /** An address as written, and not a link with words of its own. Sites cut a long one short with "…". */
    private fun isWrittenAddress(label: String, href: String): Boolean {
        fun bare(t: String): String {
            val plain = t.trim().replace(scheme, "").replace(www, "").lowercase()
            // A plus is itself in an address, and not the space a form has it for.
            return runCatching { URLDecoder.decode(plain.replace("+", "%2B"), "UTF-8") }.getOrDefault(plain)
        }
        val written = bare(label).replace(cutShort, "")
        return label.isBlank() || (written.any { it == '.' || it == '/' } && bare(href).startsWith(written))
    }

    /** What says nothing on a line once its address is gone: a quote's colon, an arrow, a bullet. */
    private val marksOnly = Regex("""^[\s:：>＞→➜※|｜•‧·*–—-]*$""")

    private fun saysNothing(line: List<JsonElement>) = line.all { n -> textIn(n)?.let { hrefOf(n) == null && marksOnly.matches(it) } == true }

    /** Whether a line says something besides addresses. */
    private fun hasWords(line: List<JsonElement>) = line.any { n ->
        val text = textIn(n) ?: return@any true
        val href = hrefOf(n)
        if (href != null) !isWrittenAddress(text, href) else split(text).any { it.second == null && !marksOnly.matches(it.first) }
    }

    /**
     * What to do with an address at the end of a line: take it out, for its card to show in its place; pass over it, as
     * it shows as something else (a photo, a video); or leave it, and those before it, in the text.
     */
    enum class LineEnd { TAKE, PASS, LEAVE }

    /**
     * Takes the addresses at the end of a line out of it. One with words after it, or words for its label, is part of a
     * sentence and stays. [decide] is told whether the line says something besides.
     */
    fun takeLineEnd(line: List<JsonElement>, decide: (url: String, withWords: Boolean) -> LineEnd): List<JsonElement> {
        var kept = line
        var taken = false
        var at = line
        var passed = emptyList<JsonElement>()
        while (true) {
            val last = at.lastOrNull() ?: break
            val text = textIn(last) ?: break
            if (last["marks"].arr.orEmpty().any { it["type"].str == "code" }) break
            var before = at.dropLast(1)
            val href = hrefOf(last)
            val url: String
            val alone: JsonElement
            if (href == null) {
                val until = untilAddress(text) ?: break
                if (until.isEmpty()) {
                    at = before
                    continue
                }
                url = split(until).last().second ?: break
                val head = until.dropLast(url.length)
                if (head.isNotEmpty()) before = before + withText(last, head)
                alone = withText(last, url)
            } else {
                if (text.isBlank() || !isWrittenAddress(text, href)) break
                url = href
                alone = last
            }
            when (decide(url, hasWords(before))) {
                LineEnd.LEAVE -> break
                LineEnd.PASS -> passed = listOf(alone) + passed
                LineEnd.TAKE -> {
                    kept = before + passed
                    taken = true
                }
            }
            at = before
        }
        return if (taken && saysNothing(kept)) emptyList() else kept
    }

    /** Columns a line of a BBS post has when it was likely cut at the margin (80, less what quoting and long words leave). */
    private const val FULL_LINE = 70
    private val restOfAddress = Regex("""^(?!https?:|--|[=_*]{3})[\w~!$&'()*+,;=:@%/?#.-]""", RegexOption.IGNORE_CASE)

    /** Whether the BBS cut the address ending this line at its margin, the rest of it starting the next: alone, it would open the wrong page. */
    fun isCutAtMargin(line: List<JsonElement>, next: List<JsonElement>?): Boolean =
        next != null && PttReflow.displayWidth(textOf(line).trimEnd()) >= FULL_LINE && restOfAddress.containsMatchIn(textOf(next))
}
