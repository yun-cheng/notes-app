package dev.notesapp.core

import java.net.URI
import kotlinx.serialization.Serializable

@Serializable
data class FeedSourceStat(
    val a: Double = 2.0,
    val b: Double = 2.0,
    val seenAt: Long = 0L,
)

@Serializable
data class FeedReadingBudget(
    val emaDailyReads: Double = 0.0,
    val todayDay: String = "",
    val todayReads: Int = 0,
)

@Serializable
data class FeedCardAi(
    val cardId: String,
    val vaultId: String = "",
    val lang: String = "",
    val labels: List<String> = emptyList(),
    val summary: String = "",
    val clusterKey: String = "",
    val clusterTitle: String = "",
    val kind: String = "news",
    val quality: Int = 3,
    val entities: List<String> = emptyList(),
    val updatedAt: Long = 0L,
)

@Serializable
data class FeedTasteProfile(
    val lang: String = "",
    val interestPrompt: String = "",
    val labelWeights: Map<String, Double> = emptyMap(),
    val authorWeights: Map<String, Double> = emptyMap(),
    val kindWeights: Map<String, Double> = emptyMap(),
    val sourceWeights: Map<String, Double> = emptyMap(),
    val learnedLabels: Map<String, Double> = emptyMap(),
    val learnedAuthors: Map<String, Double> = emptyMap(),
    val learnedKinds: Map<String, Double> = emptyMap(),
    val learnedKeywords: Map<String, Double> = emptyMap(),
    val sourceStats: Map<String, FeedSourceStat> = emptyMap(),
    val readingBudget: FeedReadingBudget? = null,
    val serendipity: Double = 0.15,
    val autoDigest: Boolean = false,
    val autoDigestSources: List<String> = emptyList(),
    val autoSummarizePosts: Boolean = false,
    val autoSummarizePostSources: List<String> = emptyList(),
    val autoSummarizeComments: Boolean = false,
    val autoSummarizeSources: List<String> = emptyList(),
    val morningBriefingHour: Int? = null,
    val tzOffsetMinutes: Int = 0,
    val timeZone: String = "",
    val morningBriefingPush: Boolean = false,
    val lastMorningBriefingDay: String = "",
    val checkinDismissedAt: Long = 0L,
    val updatedAt: Long = 0L,
)

/**
 * Partial update for `PUT /api/feeds/taste`. Only non-null fields are serialized on the wire so explicit
 * preference saves stay strictly isolated from learned updates and concurrent field edits.
 * For `morningBriefingHour`, use `morningBriefingHourSet = true` with `morningBriefingHour = null` to turn it off.
 */
data class FeedTasteProfilePatch(
    val lang: String? = null,
    val interestPrompt: String? = null,
    val labelWeights: Map<String, Double>? = null,
    val authorWeights: Map<String, Double>? = null,
    val kindWeights: Map<String, Double>? = null,
    val sourceWeights: Map<String, Double>? = null,
    val serendipity: Double? = null,
    val autoDigest: Boolean? = null,
    val autoDigestSources: List<String>? = null,
    val autoSummarizePosts: Boolean? = null,
    val autoSummarizePostSources: List<String>? = null,
    val autoSummarizeComments: Boolean? = null,
    val autoSummarizeSources: List<String>? = null,
    val morningBriefingHourSet: Boolean = false,
    val morningBriefingHour: Int? = null,
    val tzOffsetMinutes: Int? = null,
    val timeZone: String? = null,
    val morningBriefingPush: Boolean? = null,
    val resetLearned: Boolean? = null,
)

@Serializable
data class FeedDigestStateResponse(
    val enrichments: List<FeedCardAi> = emptyList(),
    val profile: FeedTasteProfile = FeedTasteProfile(),
    val votes: Map<String, Int> = emptyMap(),
    val unenrichedCount: Int = 0,
    val usage: FeedAiUsage = FeedAiUsage(),
    val aiAvailable: Boolean = false,
)

@Serializable
data class EnrichFeedDigestResponse(
    val enriched: List<FeedCardAi> = emptyList(),
    val cacheHits: Int = 0,
    val freshCount: Int = 0,
    val remainingUnenriched: Int = 0,
    val usage: FeedAiUsage = FeedAiUsage(),
)

@Serializable
data class FeedTasteResponse(
    val profile: FeedTasteProfile = FeedTasteProfile(),
)

/**
 * Pure Feed AI digest & per-board auto-summarize domain helpers, matching Web's
 * `src/domain/feedDigest.ts` and `src/domain/feedAdaptive.ts`.
 */
object FeedDigest {
    /** Minimum comments on a post before auto-summarizing comments on open. */
    const val AUTO_SUMMARIZE_MIN_COMMENTS = 5

    /** Minimum plain-text characters on a post before auto-summarizing the post on open (manual click always works). */
    const val AUTO_SUMMARIZE_POST_MIN_CHARS = 120

    private val KNOWN_PLATFORMS = setOf("rss", "youtube", "reddit", "ptt", "dcard", "instagram", "threads", "x", "facebook", "web")
    private val PTT_URL_BOARD_RE = Regex("^https?://(?:www\\.)?ptt\\.cc/bbs/([A-Za-z0-9_.-]+)(?:/|\$)", RegexOption.IGNORE_CASE)
    private val REDDIT_SRC_RE = Regex("^r/([A-Za-z0-9_]+)$", RegexOption.IGNORE_CASE)
    private val REDDIT_URL_RE = Regex("/r/([A-Za-z0-9_]+)", RegexOption.IGNORE_CASE)
    private val MULTI_SPACE_RE = Regex("\\s+")

    /** Sanitizes a normalized source/board key (`ptt:stock`, `dcard:tech_job`, `rss:stratechery.com`). */
    fun normalizeSourceKey(raw: String?): String {
        val clean = raw?.trim()?.lowercase()?.replace(MULTI_SPACE_RE, " ")?.take(64) ?: return ""
        return clean
    }

    /** Sanitizes and deduplicates a list of normalized feed source/board keys. */
    fun sanitizeSourceKeyList(raw: List<String>?, max: Int = 40): List<String> {
        if (raw.isNullOrEmpty()) return emptyList()
        val out = ArrayList<String>(minOf(raw.size, max))
        val seen = HashSet<String>()
        for (item in raw) {
            val key = normalizeSourceKey(item)
            if (key.isEmpty() || !seen.add(key)) continue
            out.add(key)
            if (out.size >= max) break
        }
        return out
    }

    /** Canonical lowercase source/board key (`ptt:soft_job`, `dcard:tech_job`, `reddit:rust`, `rss:stratechery.com`, `instagram`). */
    fun feedSourceKey(feed: CardFeedSource?): String {
        if (feed == null) return ""
        val platLower = feed.platform.trim().lowercase()
        val platform = if (platLower in KNOWN_PLATFORMS) platLower else "web"
        if (platform == "ptt") {
            val board = feed.pttBoard?.trim()?.lowercase().orEmpty()
            if (board.isNotEmpty()) return "ptt:$board"
            val m = feed.url?.let { PTT_URL_BOARD_RE.find(it) }
            if (m != null) return "ptt:${m.groupValues[1].lowercase()}"
            return "ptt"
        }
        if (platform == "dcard") {
            val forum = DcardParser.normalizeDcardForumAlias(feed.dcardForum)
                ?: DcardParser.parsePostUrl(feed.url)?.forum?.lowercase()
            if (!forum.isNullOrEmpty()) return "dcard:$forum"
            return "dcard"
        }
        if (platform == "reddit") {
            val raw = feed.source?.trim().orEmpty()
            REDDIT_SRC_RE.matchEntire(raw)?.groupValues?.getOrNull(1)?.let { return "reddit:${it.lowercase()}" }
            feed.url?.let { REDDIT_URL_RE.find(it) }?.groupValues?.getOrNull(1)?.let { return "reddit:${it.lowercase()}" }
            return "reddit"
        }
        if (platform == "instagram" || platform == "threads" || platform == "x" || platform == "facebook") {
            return platform
        }
        if (!feed.url.isNullOrBlank()) {
            val host = runCatching { URI(feed.url.trim()).host }.getOrNull()
                ?.removePrefix("www.")?.removePrefix("WWW.")?.lowercase()
            if (!host.isNullOrEmpty()) return "$platform:${host.take(48)}"
        }
        val src = feed.source?.trim()?.lowercase()?.replace(MULTI_SPACE_RE, " ")?.take(48).orEmpty()
        return if (src.isNotEmpty()) "$platform:$src" else platform
    }

    /** Maps a subscribed Space Feed item (PTT RSS, Dcard RSSHub, generic RSS, or push bridge) to its canonical source key. */
    fun spaceFeedSourceKey(kind: String, platform: String, title: String, url: String?): String {
        val platLower = platform.trim().lowercase()
        val normPlat = if (platLower in KNOWN_PLATFORMS) platLower else "web"
        if (kind.equals("rss", ignoreCase = true) && !url.isNullOrBlank()) {
            val pttBoard = PTT_URL_BOARD_RE.find(url.trim())?.groupValues?.getOrNull(1)
            if (!pttBoard.isNullOrBlank()) return "ptt:${pttBoard.lowercase()}"
            if (normPlat == "dcard") {
                val forum = DcardParser.parseDcardRssHubForum(url, title)
                if (forum != null) return "dcard:${forum.lowercase()}"
            }
            return feedSourceKey(CardFeedSource(platform = normPlat, source = title, url = url))
        }
        if (normPlat == "ptt") return "ptt"
        if (normPlat == "dcard") {
            val forum = DcardParser.parseDcardRssHubForum(url, title)
            return if (forum != null) "dcard:${forum.lowercase()}" else "dcard"
        }
        return feedSourceKey(CardFeedSource(platform = normPlat, source = title))
    }

    fun spaceFeedSourceKey(feed: SpaceFeedItem): String =
        spaceFeedSourceKey(kind = feed.kind, platform = feed.platform, title = feed.title, url = feed.url)

    /** Formats a canonical sourceKey into a concise user-facing label (`ptt:soft_job` -> `PTT Soft_Job`, `dcard:tech_job` -> `Dcard 科技業`). */
    fun formatSourceKeyLabel(key: String): String {
        val k = key.trim()
        if (k.isEmpty()) return ""
        if (k.startsWith("ptt:")) {
            val board = k.substring(4)
            val known = PttFeeds.BOARD_PRESETS.firstOrNull { it.board.equals(board, ignoreCase = true) }
            return "PTT ${known?.board ?: board}"
        }
        if (k.startsWith("dcard:")) {
            val alias = k.substring(6)
            return "Dcard ${DcardParser.forumDisplayName(alias, null) ?: alias}"
        }
        if (k == "dcard") return "Dcard"
        if (k.startsWith("reddit:")) return "r/${k.substring(7)}"
        if (k.startsWith("rss:") || k.startsWith("web:")) return k.substringAfter(':')
        if (k.startsWith("youtube:")) return "YouTube · ${k.substring(8)}"
        if (k == "x") return "X"
        if (k == "ptt") return "PTT"
        return k.replaceFirstChar { it.uppercase() }
    }

    /** Returns true when `feed` matches the user's selected board/source list (`[]` = all boards/sources). */
    fun matchesAutoSourceFilter(feed: CardFeedSource?, selectedSources: List<String>?): Boolean {
        if (selectedSources.isNullOrEmpty()) return true
        val key = feedSourceKey(feed)
        if (key.isEmpty()) return false
        if (key in selectedSources) return true
        // Bare platform keys (e.g. `ptt`, `dcard` from push bridges) match any board on that platform, mirroring SQL filtering.
        val sep = key.indexOf(':')
        return sep > 0 && key.substring(0, sep) in selectedSources
    }

    /** Returns true when a post should automatically summarize itself on open according to user preferences. */
    fun shouldAutoSummarizePost(
        autoSummarizePosts: Boolean,
        autoSummarizePostSources: List<String>?,
        feed: CardFeedSource?,
        textLength: Int,
    ): Boolean {
        if (!autoSummarizePosts) return false
        if (textLength < AUTO_SUMMARIZE_POST_MIN_CHARS) return false
        return matchesAutoSourceFilter(feed, autoSummarizePostSources)
    }

    fun shouldAutoSummarizePost(profile: FeedTasteProfile?, feed: CardFeedSource?, textLength: Int): Boolean {
        if (profile == null) return false
        return shouldAutoSummarizePost(profile.autoSummarizePosts, profile.autoSummarizePostSources, feed, textLength)
    }

    /** Returns true when a post should automatically summarize comments on open according to user preferences. */
    fun shouldAutoSummarizeComments(
        autoSummarizeComments: Boolean,
        autoSummarizeSources: List<String>?,
        feed: CardFeedSource?,
        commentCount: Int,
    ): Boolean {
        if (!autoSummarizeComments) return false
        if (commentCount < AUTO_SUMMARIZE_MIN_COMMENTS) return false
        return matchesAutoSourceFilter(feed, autoSummarizeSources)
    }

    fun shouldAutoSummarizeComments(profile: FeedTasteProfile?, feed: CardFeedSource?, commentCount: Int): Boolean {
        if (profile == null) return false
        return shouldAutoSummarizeComments(profile.autoSummarizeComments, profile.autoSummarizeSources, feed, commentCount)
    }

    /** Returns true when a specific normalized board/source key is covered by an `(enabled, selectedSources)` automation pair. */
    fun isSourceAutoSummarizeEnabled(enabled: Boolean, selectedSources: List<String>?, sourceKey: String): Boolean {
        if (!enabled) return false
        val norm = normalizeSourceKey(sourceKey)
        if (norm.isEmpty()) return false
        if (selectedSources.isNullOrEmpty()) return true
        if (norm in selectedSources) return true
        val sep = norm.indexOf(':')
        return sep > 0 && norm.substring(0, sep) in selectedSources
    }

    /**
     * Pure toggle helper for turning a single board/source ON or OFF in an `(enabled, selectedSources)` pair
     * (where `enabled && selectedSources.isEmpty()` means "All boards").
     */
    fun togglePerBoardAutoSummarize(
        enabled: Boolean,
        selectedSources: List<String>?,
        allKnownKeys: List<String>,
        rawBoardKey: String,
        nextOn: Boolean,
    ): Pair<Boolean, List<String>> {
        val boardKey = normalizeSourceKey(rawBoardKey)
        val currentSources = sanitizeSourceKeyList(selectedSources)
        if (boardKey.isEmpty()) return enabled to currentSources

        if (nextOn) {
            if (!enabled) return true to listOf(boardKey)
            if (currentSources.isEmpty()) return true to emptyList()
            return true to sanitizeSourceKeyList(currentSources + boardKey)
        }

        if (!enabled) return false to emptyList()
        if (currentSources.isEmpty()) {
            val remaining = sanitizeSourceKeyList(allKnownKeys).filter { it != boardKey }
            return if (remaining.isEmpty()) false to emptyList() else true to remaining
        }
        val remaining = currentSources.filter { it != boardKey }
        return if (remaining.isEmpty()) false to emptyList() else true to remaining
    }
}
