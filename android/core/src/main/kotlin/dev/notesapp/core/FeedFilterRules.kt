package dev.notesapp.core

/** One of the Source or Platform chip's choices. [count] is null for platforms. */
data class FeedSourceChoice(val key: String, val label: String, val count: Int? = null)

/** A category picked on a post. It belongs to its own board: Stock's 新聞 isn't Gossiping's. */
data class FeedCategoryPick(val category: String, val sourceKey: String? = null)

enum class FeedGenderFilter(val key: String, val label: String) {
    ALL("", "All genders"),
    MALE("M", "Male (藍頭)"),
    FEMALE("F", "Female (粉頭)"),
    OTHER("other", "Other / Unspecified"),
}

/** The feed list's filter chips, as the web's `feedFilters.ts`. */
object FeedFilterRules {
    private val PLATFORMS = listOf(
        "instagram", "threads", "x", "facebook", "ptt", "dcard", "youtube", "reddit", "bluesky", "mastodon", "rss", "web",
    )
    private const val BEFORE_TAG = "([「『（【,，、。!！?？:：;；"
    private const val AFTER_TAG = ")]」』）】#＃,，、。!！?？:：;；"

    /** The boards that have posts in one space: up to 50, the most first. */
    fun sources(feeds: List<CardFeedSource?>, spaceName: String?, settings: SpaceFeedSettings?): List<FeedSourceChoice> {
        val counts = HashMap<String, Int>()
        for (feed in feeds) {
            val key = FeedDigest.feedSourceKey(feed)
            if (key.isNotEmpty()) counts.merge(key, 1, Int::plus)
        }
        val space = spaceName.orEmpty().trim().lowercase()
        return counts.entries
            .sortedWith(compareByDescending<Map.Entry<String, Int>> { it.value }.thenBy { it.key })
            .take(50)
            .map { (key, count) ->
                val label = withoutSpacePlatform(sourceLabel(key), space)
                FeedSourceChoice(key, if (SpaceFeedSettings.isFeedSourceKeySensitive(key, settings)) "$label · Sensitive" else label, count)
            }
    }

    /** The sites that have posts over all feeds, always in the same order. */
    fun platforms(present: Set<String>): List<FeedSourceChoice> =
        PLATFORMS.filter { it in present }.map { FeedSourceChoice(it, PttFeeds.platformLabel(it)) }

    fun platformOf(feed: CardFeedSource?): String? =
        feed?.platform?.trim()?.lowercase()?.let { if (it in PLATFORMS) it else "web" }

    fun sourceLabel(key: String): String = FeedDigest.formatSourceKeyLabel(key).ifEmpty { key }

    /** "Stock › 新聞", or only the category in a space that is that board. */
    fun categoryLabel(pick: FeedCategoryPick, spaceName: String?): String {
        val key = pick.sourceKey?.takeIf { it.isNotEmpty() } ?: return pick.category
        val board = sourceLabel(key)
        val space = spaceName.orEmpty().trim().lowercase()
        val low = board.lowercase()
        if (space.isNotEmpty() && (space == low || space == low.removePrefix("ptt ").removePrefix("dcard "))) return pick.category
        return "${withoutSpacePlatform(board, space)} › ${pick.category}"
    }

    fun matches(pick: FeedCategoryPick?, category: String?, sourceKey: String?): Boolean =
        pick == null || (!category.isNullOrEmpty() && category == pick.category && (pick.sourceKey.isNullOrEmpty() || sourceKey == pick.sourceKey))

    /** Whether a post has the #tag picked: among its own, or written in it. [words] is only asked for when it's needed. */
    fun matchesTag(tag: String?, feed: CardFeedSource?, words: () -> String): Boolean {
        val low = tag.orEmpty().trimStart('#', '＃').trim().lowercase()
        if (low.isEmpty()) return true
        return feed?.dcardTopics.orEmpty().any { it.trim().lowercase() == low } || hasTag(words().lowercase(), low)
    }

    fun matchesGender(filter: FeedGenderFilter, feed: CardFeedSource?): Boolean {
        if (filter == FeedGenderFilter.ALL) return true
        if (platformOf(feed) != "dcard") return false
        val gender = feed?.dcardAuthorGender
        return if (filter == FeedGenderFilter.OTHER) gender != "M" && gender != "F" else gender == filter.key
    }

    /** [tag] after a #, standing on its own: neither in an address nor the start of a longer one. */
    private fun hasTag(text: String, tag: String): Boolean {
        var at = text.indexOf(tag)
        while (at >= 0) {
            val end = at + tag.length
            if (at > 0 && text[at - 1] in "#＃" &&
                (at == 1 || text[at - 2].let { it.isWhitespace() || it in BEFORE_TAG }) &&
                (end == text.length || text[end].let { it.isWhitespace() || it in AFTER_TAG })
            ) return true
            at = text.indexOf(tag, at + 1)
        }
        return false
    }

    /** Leaves "PTT " or "Dcard " out of a board's name in a space already named after that site. */
    private fun withoutSpacePlatform(label: String, space: String): String {
        val site = listOf("ptt", "dcard").firstOrNull { space.startsWith(it) && label.startsWith("$it ", ignoreCase = true) } ?: return label
        return label.drop(site.length + 1)
    }
}
