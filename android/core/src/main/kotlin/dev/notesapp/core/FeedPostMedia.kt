package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** A feed post's links as cards in the list, and its photos to save, as the web's `feedPostMedia.ts`. */
object FeedPostMedia {
    /** How many of a post's links show as cards under its text. */
    const val MAX_LINK_CARDS = 3
    private const val MAX_ARCHIVED = 60

    /** One key for the addresses of one page, or of one shared photo. */
    internal fun linkCardKey(url: String): String =
        ShortMediaLink.parse(url)?.let { "sm:${it.canonicalUrl}" } ?: FeedLinks.sameLinkKey(url) ?: url

    private fun pictureSet(images: List<String>): Set<String> = images.mapTo(LinkedHashSet()) { PttFeeds.normalizeImageUrl(it) ?: it }

    /** A photo's address as it's fetched and kept, or null for one that isn't a photo's. */
    private fun canonical(raw: String, pictures: Set<String>): String? {
        if (ShortMediaLink.isShortMediaUrl(raw) || ShortMediaLink.isHostedUrl(raw)) return null
        return FeedDisplay.resolveInlineImageUrl(raw, pictures)
            ?: PttFeeds.safeHttpUrl(raw)?.takeIf { url -> runCatching { java.net.URI(url).host }.getOrNull()?.let(DcardParser::isPublicHostname) == true }
    }

    /**
     * A post's links to show as cards, one page once however its address was shared. Its photos aren't among them, as they
     * show as photos, nor are links that delete what they're to.
     */
    fun linksToCard(title: String, content: JsonElement, feed: CardFeedSource?): List<String> {
        val pictures = pictureSet(feed?.images.orEmpty() + feed?.archivedImages.orEmpty())
        val shown = pictures.mapNotNullTo(HashSet(), FeedDisplay::feedImageDedupeKey)
        val inTitle = Doc.splitLinks(title).mapNotNull { it.second }.filter(ShortMediaLink::isShortMediaUrl)
        return (inTitle + Doc.linkUrls(content)).filterNot { url ->
            ShortMediaLink.isDestructiveUrl(url) ||
                (shown.isNotEmpty() && FeedDisplay.resolveInlineImageUrl(url, pictures)?.let { FeedDisplay.feedImageDedupeKey(it) in shown } == true)
        }.distinctBy(::linkCardKey)
    }

    private val listMarker = Regex("""^(?:[•☐☑]|\d+\.)\s+""")
    private val betweenLinks = Regex("""[\s.。,，;；!！]*""")

    /** Whether a line is only addresses that have their cards, so it needn't be written as well. */
    internal fun isOnlyCardedLinks(line: String, keys: Set<String>): Boolean {
        if (keys.isEmpty()) return false
        val parts = Doc.splitLinks(line.trim().replace(listMarker, ""))
        return parts.any { it.second != null } &&
            parts.all { (text, href) -> if (href != null) linkCardKey(href) in keys else betweenLinks.matches(text) }
    }

    /** A preview without the lines that are only addresses shown as [cards] under it. */
    fun excerptWithout(text: String, cards: List<String>): String {
        val keys = cards.mapTo(HashSet(), ::linkCardKey)
        return text.split('\n').filterNot { isOnlyCardedLinks(it, keys) }.joinToString("\n").replace(Regex("\n{3,}"), "\n\n").trim()
    }

    /** A post's photos that are still only on their site: those in its text first, then the rest. */
    fun photoUrls(content: JsonElement, feed: CardFeedSource): List<String> {
        val pictures = pictureSet(feed.images)
        val saved = feed.archivedImages.flatMap { listOf(it, canonical(it, pictures) ?: it) }.mapNotNullTo(HashSet(), FeedDisplay::feedImageDedupeKey)
        val out = LinkedHashMap<String, String>()
        fun add(url: String?) {
            val key = FeedDisplay.feedImageDedupeKey(url) ?: return
            if (key !in saved) out.putIfAbsent(key, url!!)
        }
        fun walk(node: JsonElement) {
            when (Doc.type(node)) {
                "image" -> node["attrs"]["src"].str?.let { add(canonical(it, pictures)) }
                "text" -> {
                    val href = node["marks"].arr?.firstOrNull { it["type"].str == "link" }?.get("attrs")?.get("href").str
                    val hrefs = href?.let(::listOf) ?: Doc.splitLinks(node["text"].str.orEmpty()).mapNotNull { it.second }
                    hrefs.forEach { add(FeedDisplay.resolveInlineImageUrl(it, pictures)) }
                }
            }
            node["content"].arr?.forEach(::walk)
        }
        walk(content)
        feed.images.forEach { add(canonical(it, pictures)) }
        return out.values.toList()
    }

    /**
     * A post's text and source once photos of it ([savedUrls]) are saved: they're at its top as the entry's own ([nodes]),
     * and no longer among those shown from their site. [feed] is as stored, so what this app doesn't know stays.
     */
    fun withSavedPhotos(content: JsonElement, feed: JsonObject, nodes: List<JsonElement>, savedUrls: List<String>): Pair<JsonObject, JsonObject> {
        val blocks = content["content"].arr.orEmpty().filter { Doc.type(it) != "paragraph" || !it["content"].arr.isNullOrEmpty() }
        val doc = jobj("type" to j("doc"), "content" to jarr(nodes + blocks.ifEmpty { listOf(jobj("type" to j("paragraph"))) }))
        val images = feed["images"].arr.orEmpty().mapNotNull { it.str }
        val pictures = pictureSet(images)
        val saved = savedUrls.toSet()
        val left = images.filter { it !in saved && (canonical(it, pictures) ?: it) !in saved }
        val archived = (feed["archivedImages"].arr.orEmpty().mapNotNull { it.str } + savedUrls.map { canonical(it, pictures) ?: it }).distinct()
        val next = feed.toMutableMap()
        if (left.isEmpty()) next.remove("images") else next["images"] = jstrings(left)
        if (archived.isEmpty()) next.remove("archivedImages") else next["archivedImages"] = jstrings(archived.takeLast(MAX_ARCHIVED))
        return doc to JsonObject(next)
    }
}
