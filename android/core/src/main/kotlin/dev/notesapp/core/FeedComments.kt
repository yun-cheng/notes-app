package dev.notesapp.core

/** Which of a PTT post's comments show: what its menu says, and what the button says once picked. */
enum class PttCommentFilter(val label: String, val short: String) {
    ALL("All comments", "All"),
    UP("Upvoted (↑)", "Upvoted"),
    DOWN("Downvoted (↓)", "Downvoted"),
    OP("Author (OP)", "OP only"),
}

/** Which of a Dcard post's comments show. */
enum class DcardCommentFilter(val label: String, val short: String) {
    ALL("All comments", "All"),
    POPULAR("Popular", "Popular"),
    HOST("Author (OP)", "OP only"),
}

/** Finding, filtering and blocking a feed post's comments, as the web's `PttComments.tsx` and `DcardComments.tsx`. */
object FeedComments {
    /** Filter and Search show from this many comments on. */
    const val FILTERS_FROM = 6

    private val NICKNAME_RE = Regex("\\s*\\(.*\\)\\s*$")
    private val PTT_FLOOR_RE = Regex("^(?:#(\\d{1,5})|(\\d{1,5})[fF樓])$")
    private val PTT_DIGITS_RE = Regex("^\\d{1,5}$")
    private val DCARD_FLOOR_RE = Regex("^#?b?(\\d+)(?:-(\\d+))?$", RegexOption.IGNORE_CASE)

    /** A name as blocked names are compared: no leading @, no nickname in brackets, any case. */
    fun authorMatchKey(raw: String?): String {
        return withoutNickname(raw.orEmpty()).lowercase()
    }

    /** A name without its @ and PTT nickname: "alice99" for "@alice99 (Alice)". */
    fun withoutNickname(raw: String): String {
        val trimmed = raw.trim().trimStart('@')
        return trimmed.replace(NICKNAME_RE, "").trim().ifEmpty { trimmed }
    }

    fun blockedKeys(mutedAuthors: List<String>?): Set<String> =
        mutedAuthors.orEmpty().mapNotNullTo(HashSet()) { authorMatchKey(it).ifEmpty { null } }

    private fun handleKey(authorKey: String?): String =
        authorKey?.takeIf { it.startsWith("persona:") }?.let { authorMatchKey(it.removePrefix("persona:")) }.orEmpty()

    /** On Dcard only a name that's one person's can be blocked: a school's is many people's, and the post's author isn't. */
    fun canBlockDcard(author: String, authorKey: String?): Boolean =
        authorKey != null && authorKey != "op" && !FeedDisplay.isGenericAnonymousAuthor(author)

    fun isDcardBlocked(author: String, authorKey: String?, blocked: Set<String>): Boolean =
        canBlockDcard(author, authorKey) && (authorMatchKey(author) in blocked || handleKey(authorKey) in blocked)

    /** The space's blocked names with `author` added, or taken out. */
    fun withBlocked(mutedAuthors: List<String>?, author: String, authorKey: String? = null, block: Boolean): List<String> {
        val names = mutedAuthors.orEmpty()
        if (block) return SpaceFeedSettings.normalizeMuteList(names + author.trim(), stripLeadingAt = true)
        val gone = setOf(authorMatchKey(author), handleKey(authorKey)) - ""
        return names.filterNot { authorMatchKey(it) in gone }
    }

    /** How many comments a PTT post has: its votes count those the page leaves out. */
    fun pttTotal(res: PttCommentsResponse): Int = maxOf(res.comments.size, res.pushCount + res.booCount + res.arrowCount)

    fun filterPtt(
        comments: List<MergedPttComment>,
        filter: PttCommentFilter = PttCommentFilter.ALL,
        postAuthor: String = "",
        onlyBy: String? = null,
        query: String = "",
        blocked: Set<String> = emptySet(),
    ): List<MergedPttComment> {
        val q = query.trim()
        val explicit = PTT_FLOOR_RE.matchEntire(q)?.let { it.groupValues[1].ifEmpty { it.groupValues[2] }.toInt() }
        val floor = explicit ?: q.takeIf(PTT_DIGITS_RE::matches)?.toInt()
        return comments.filter { c ->
            val passes = when (filter) {
                PttCommentFilter.ALL -> true
                PttCommentFilter.UP -> c.tag == "推"
                PttCommentFilter.DOWN -> c.tag == "噓"
                PttCommentFilter.OP -> postAuthor.isNotEmpty() && c.userId.equals(postAuthor, ignoreCase = true)
            }
            when {
                !passes || (onlyBy != null && !c.userId.equals(onlyBy, ignoreCase = true)) -> false
                q.isEmpty() || (floor != null && floor in c.floor..c.endFloor) -> true
                explicit != null || authorMatchKey(c.userId) in blocked -> false
                else -> c.content.contains(q, ignoreCase = true) || c.userId.contains(q, ignoreCase = true)
            }
        }
    }

    fun filterDcard(
        comments: List<DcardComment>,
        filter: DcardCommentFilter = DcardCommentFilter.ALL,
        onlyBy: String? = null,
        query: String = "",
        blocked: Set<String> = emptySet(),
    ): List<DcardComment> {
        val q = query.trim()
        val floor = DCARD_FLOOR_RE.matchEntire(q)?.groupValues
        fun hits(author: String, isHost: Boolean, key: String?, content: String): Boolean =
            !isDcardBlocked(author, DcardParser.uniqueCommentAuthorKey(author, isHost, key), blocked) &&
                (author.contains(q, ignoreCase = true) || content.contains(q, ignoreCase = true))
        return comments.filter { c ->
            when {
                !passes(c, filter) -> false
                onlyBy != null && DcardParser.uniqueCommentAuthorKey(c.author, c.isHost, c.authorKey) != onlyBy &&
                    c.subComments.none { DcardParser.uniqueCommentAuthorKey(it.author, it.isHost, it.authorKey) == onlyBy } -> false
                q.isEmpty() -> true
                floor != null && floor[1] == c.floor.toString() ->
                    floor[2].isEmpty() || c.subComments.any { it.subFloor.toString() == floor[2] }
                else -> hits(c.author, c.isHost, c.authorKey, c.content) ||
                    c.subComments.any { hits(it.author, it.isHost, it.authorKey, it.content) }
            }
        }
    }

    fun countDcard(comments: List<DcardComment>, filter: DcardCommentFilter): Int = comments.count { passes(it, filter) }

    private fun passes(c: DcardComment, filter: DcardCommentFilter): Boolean = when (filter) {
        DcardCommentFilter.ALL -> true
        DcardCommentFilter.POPULAR -> c.isPopular || (c.likeCount ?: 0) >= 5
        DcardCommentFilter.HOST -> c.isHost || c.subComments.any { it.isHost }
    }
}
