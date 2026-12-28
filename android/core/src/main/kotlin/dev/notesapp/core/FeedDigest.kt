package dev.notesapp.core

import java.net.URI
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlin.math.sqrt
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
) {
    /** How many posts are read on a usual day. A busy today counts for a quarter. */
    val dailyReads: Int get() {
        val today = todayReads.toDouble()
        return (if (emaDailyReads > 0) max(emaDailyReads, emaDailyReads * 0.75 + today * 0.25) else today).roundToInt()
    }
    val pace: FeedReadingPace get() = when {
        dailyReads <= 10 -> FeedReadingPace.LIGHT
        dailyReads <= 30 -> FeedReadingPace.STEADY
        else -> FeedReadingPace.AVID
    }
}

/** How much someone reads, and [serendipity]: how many posts from outside their taste suit that. */
enum class FeedReadingPace(val label: String, val serendipity: Double) {
    LIGHT("Light", 0.12), STEADY("Steady", 0.16), AVID("Avid", 0.22)
}

@Serializable
data class ConfiguredFeedSource(
    val vaultId: String = "",
    val key: String = "",
)

@Serializable
data class FeedCardAi(
    val cardId: String,
    val vaultId: String = "",
    val lang: String = "",
    val labels: List<String> = emptyList(),
    val summary: String = "",
    val detailSummary: String = "",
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
    val posVec: String = "",
    val negVec: String = "",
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
    val dismissCheckIn: Boolean? = null,
)

@Serializable
data class FeedDigestStateResponse(
    val enrichments: List<FeedCardAi> = emptyList(),
    val profile: FeedTasteProfile = FeedTasteProfile(),
    val votes: Map<String, Int> = emptyMap(),
    val saved: Map<String, Long> = emptyMap(),
    val configuredSources: List<ConfiguredFeedSource> = emptyList(),
    val unenrichedCount: Int = 0,
    val usage: FeedAiUsage = FeedAiUsage(),
    val aiAvailable: Boolean = false,
    val latestMorningBriefing: FeedBriefing? = null,
    /** What each post is about, as numbers, to rank it by what was read before. */
    val embeddings: Map<String, String> = emptyMap(),
    val discoveries: List<FeedBoardDiscovery> = emptyList(),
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

@Serializable
data class FeedFeedbackResponse(
    val profile: FeedTasteProfile = FeedTasteProfile(),
    val vote: Int = 0,
    val saved: Boolean = false,
)

@Serializable
data class FeedSignalEvent(
    val cardId: String,
    val signal: String,
)

@Serializable
data class FeedFeedbackBatchResponse(
    val profile: FeedTasteProfile = FeedTasteProfile(),
    val processed: Int = 0,
)

@Serializable
data class FeedRefetchCardResponse(
    val ok: Boolean = false,
    val syncedAt: Long = 0L,
    val updated: Boolean = false,
    val commentCount: Int? = null,
)

@Serializable
data class FeedBriefingHighlight(
    val title: String = "",
    val summary: String = "",
    val cardIds: List<String> = emptyList(),
    val labels: List<String> = emptyList(),
)

@Serializable
data class FeedBriefing(
    val scopeKey: String = "",
    val windowKey: String = "7d",
    val label: String = "",
    val lang: String = "",
    val headline: String = "",
    val summary: String = "",
    val highlights: List<FeedBriefingHighlight> = emptyList(),
    val contrarian: String = "",
    val cardCount: Int = 0,
    val generatedAt: Long = 0L,
    val cached: Boolean = false,
)

@Serializable
data class FeedBriefingResponse(
    val briefing: FeedBriefing = FeedBriefing(),
    val usage: FeedAiUsage = FeedAiUsage(),
    /** Made with posts of PIN or hidden spaces that were unlocked: never kept as the morning one. */
    val includesPrivate: Boolean = false,
)

@Serializable
data class FeedAskCitation(
    val cardId: String = "",
    val note: String = "",
)

@Serializable
data class FeedAskResponse(
    val answer: String = "",
    val citations: List<FeedAskCitation> = emptyList(),
    val cardCount: Int = 0,
    val usage: FeedAiUsage = FeedAiUsage(),
)

@Serializable
data class FeedFetchLogEntry(
    val id: String = "",
    val at: Long = 0L,
    val kind: String = "",
    val platform: String = "",
    val target: String = "",
    val source: String = "",
    val status: String = "ok",
    val imported: Int = 0,
    val updated: Int = 0,
    val count: Int = 0,
    val message: String? = null,
)

@Serializable
data class FeedFetchLogsResponse(
    val logs: List<FeedFetchLogEntry> = emptyList(),
)

data class FeedLabelTrend(
    val label: String,
    val recentCount: Int,
    val baselineCount: Int,
    val changePct: Int?, // null => NEW
)

data class EffectiveFeedSignals(
    val labels: List<String> = emptyList(),
    val kind: String? = null,
    val entities: List<String> = emptyList(),
)

data class FeedRankReason(
    val text: String,
    val delta: Int,
)

data class ScoredFeedCard(
    val card: Card,
    val score: Int,
    val reasons: List<FeedRankReason> = emptyList(),
)

data class FeedPreviewPick(
    val card: Card? = null,
    val allSensitiveHidden: Boolean = false,
    val newestLiveAt: Long = 0L,
)

/**
 * Pure Feed AI digest, per-board auto-summarize, and zero-AI ranking domain helpers, matching Web's
 * `src/domain/feedDigest.ts` and `src/domain/feedAdaptive.ts`.
 */
object FeedDigest {
    /** Minimum comments on a post before auto-summarizing comments on open. */
    const val AUTO_SUMMARIZE_MIN_COMMENTS = 5

    /** Minimum plain-text characters on a post before auto-summarizing the post on open (manual click always works). */
    const val AUTO_SUMMARIZE_POST_MIN_CHARS = 120

    private const val HALF_LIFE_MS = 36.0 * 3_600_000.0
    private const val PREVIEW_HALF_LIFE_MS = 18.0 * 3_600_000.0
    private const val DAY_MS = 86_400_000.0
    private const val BANDIT_PRIOR_A = 2.0
    private const val BANDIT_PRIOR_B = 2.0
    private const val LN2 = 0.6931471805599453

    fun isKnownPlatform(platform: String): Boolean = platform in KNOWN_PLATFORMS

    private val KNOWN_PLATFORMS = setOf("rss", "youtube", "reddit", "ptt", "dcard", "instagram", "threads", "x", "facebook", "web")
    private val PTT_URL_BOARD_RE = Regex("^https?://(?:www\\.)?ptt\\.cc/bbs/([A-Za-z0-9_.-]+)(?:/|\$)", RegexOption.IGNORE_CASE)
    private val REDDIT_SRC_RE = Regex("^r/([A-Za-z0-9_]+)$", RegexOption.IGNORE_CASE)
    private val REDDIT_URL_RE = Regex("/r/([A-Za-z0-9_]+)", RegexOption.IGNORE_CASE)
    private val MULTI_SPACE_RE = Regex("\\s+")
    private val DISCUSSION_TITLE_RE = Regex("^\\[(?:問卦|請益|討論|閒聊|問題|求救|發問)]|(?:請問|請益|怎麼選|求推薦|有沒有.+卦)")
    private val YOUTUBE_URL_RE = Regex("(?:https?://)?(?:www\\.|m\\.)?(?:youtube\\.com/(?:watch\\?v=|shorts/)|youtu\\.be/)", RegexOption.IGNORE_CASE)
    private val LEADING_HASH_RE = Regex("^#+")
    private val LEADING_AT_RE = Regex("^@+")
    private val NON_ASCII_RE = Regex("[^\\x00-\\x7f]")
    private val UPPER_ASCII_RE = Regex("[A-Z]")
    private val WORD_START_RE = Regex("\\b[a-z]")
    private val PTT_PUSH_DIGITS_RE = Regex("^\\d+$")
    private val PTT_BOO_LABEL_RE = Regex("^X(\\d|X)$", RegexOption.IGNORE_CASE)
    private val ASCII_ONLY_RE = Regex("^[\\x00-\\x7f]+$")
    private const val ASCII_WORD_EDGE = "(?:(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?=[A-Za-z0-9_]))"
    private val NEG_CLAUSE_RE = Regex("\\b(?:less|no|avoid|hide|skip|mute|downrank|without|don'?t|not)\\b|(?:少看|不要|避免|隱藏|過濾)", RegexOption.IGNORE_CASE)
    private val CLAUSE_SPLIT_RE = Regex("[;\\n]+|,\\s*(?=(?:less|no|avoid|hide|skip|mute|downrank|without|not|don'?t)\\b|(?:少看|不要|避免|隱藏|過濾))|\\b(?:but|except)\\b", RegexOption.IGNORE_CASE)
    private val TOKEN_SPLIT_RE = Regex("[,，、/|]+|\\s+")
    private val TOKEN_TRIM_RE = Regex("^[^\\p{L}\\p{N}@#]+|[^\\p{L}\\p{N}]+$")
    private val LEADING_HASH_AT_RE = Regex("^[#@]+")
    private val PURE_DIGITS_RE = Regex("^\\d+$")
    private val REPLY_PREFIX_RE = Regex("^(?:(?:Re|Fw|Fwd):\\s*)+", RegexOption.IGNORE_CASE)
    private val PTT_TITLE_BRACKET_RE = Regex("^(?:\\[[^\\[\\]]{1,12}]\\s*)+")
    private val URL_STRIP_RE = Regex("https?://\\S+", RegexOption.IGNORE_CASE)
    private val ENGLISH_TOKEN_RE = Regex("(?:[a-z][a-z0-9_+#.-]{1,23}|\\d+[a-z][a-z0-9_-]{0,12})", RegexOption.IGNORE_CASE)
    private val CJK_RUN_RE = Regex("[\\u4e00-\\u9fff]{2,}")
    private val TRAILING_TOKEN_PUNCT_RE = Regex("[._-]+$")

    private val KEYWORD_STOPWORDS = setOf(
        "in", "on", "to", "of", "is", "it", "at", "by", "as", "an", "be", "do", "we", "he", "my", "so",
        "up", "no", "or", "if", "us", "am", "me", "go", "hi", "ok",
        "the", "and", "for", "with", "from", "that", "this", "have", "has", "had", "are", "was", "were",
        "will", "would", "could", "should", "about", "into", "over", "after", "before", "what", "when",
        "where", "which", "who", "why", "how", "your", "our", "their", "they", "them", "you", "not",
        "but", "out", "all", "any", "can", "just", "new", "more", "most", "some", "very", "than", "then",
        "now", "here", "there", "also", "only", "like", "make", "made", "get", "got", "one", "two", "first",
        "https", "http", "www", "com", "html", "re", "fw", "fwd", "ptt", "dcard",
        "請問", "大家", "可以", "什麼", "怎麼", "為什麼", "這樣", "這個", "那個", "不是", "沒有", "真的",
        "現在", "今天", "昨天", "明天", "一下", "一個", "一樣", "覺得", "應該", "還是", "因為", "所以",
        "但是", "如果", "已經", "開始", "出來", "問題", "分享", "心得", "新聞", "問卦", "請益", "情報",
        "討論", "閒聊", "公告", "爆卦", "求助", "推薦", "八卦", "台灣", "台北", "網友", "鄉民", "是不是",
        "低卡", "卡友", "原po", "微西斯", "黑特", "發問", "二更", "三更",
    )

    private val SHORT_ASCII_ALLOWLIST = setOf(
        "ai", "ml", "js", "ts", "ui", "ux", "db", "os", "vr", "ar", "3d", "5g", "ev", "c#", "ci", "cd", "qa", "ip", "pr",
    )

    private val PROMPT_STOPWORDS = setOf(
        "more", "less", "no", "not", "without", "mute", "downrank", "avoid", "hide", "skip", "don't", "dont",
        "about", "with", "from", "that", "this", "like", "want", "read", "posts", "post", "articles", "news",
        "updates", "show", "only", "prefer", "focus", "and", "the", "for", "into", "over", "than", "very",
        "good", "high", "signal", "少看", "不要", "避免", "隱藏", "過濾", "多看", "喜歡",
    )

    /** What a post can be, as the AI sorts it, in the order Feed algorithm lists them. */
    val FEED_KIND_LABELS: Map<String, String> = linkedMapOf(
        "news" to "News",
        "deep-dive" to "Deep dive",
        "opinion" to "Opinion",
        "launch" to "Launch",
        "visual" to "Visual",
        "personal" to "Personal",
        "promo" to "Promo",
    )

    private val SOURCE_VELOCITY_PRIORS: Map<String, Double> = mapOf(
        "ptt:gossiping" to 4.8,
        "ptt:stock" to 3.6,
        "ptt:baseball" to 3.8,
        "ptt:nba" to 3.4,
        "ptt:c_chat" to 2.6,
        "ptt:beauty" to 2.4,
        "ptt:lifeismoney" to 2.2,
        "ptt:mobilecomm" to 1.8,
        "ptt:soft_job" to 1.4,
        "ptt:tech_job" to 1.6,
        "ptt:japan_travel" to 1.3,
        "ptt:home-sale" to 1.5,
        "dcard:trending" to 6.5,
        "dcard:tech_job" to 2.2,
        "dcard:softwareengineer" to 1.6,
        "dcard:stock" to 3.4,
        "dcard:money" to 2.4,
        "dcard:job" to 2.6,
        "dcard:house" to 1.8,
        "dcard:3c" to 2.0,
        "dcard:apple" to 2.1,
        "dcard:relationship" to 4.6,
        "dcard:mood" to 4.2,
        "dcard:talk" to 3.6,
        "dcard:funny" to 4.0,
        "dcard:food" to 2.5,
        "dcard:travel" to 2.2,
        "dcard:acg" to 2.3,
    )

    /** Sanitizes a normalized source/board key (`ptt:stock`, `dcard:tech_job`, `rss:stratechery.com`). */
    fun normalizeSourceKey(raw: String?): String {
        val clean = raw?.trim()?.lowercase()?.replace(MULTI_SPACE_RE, " ")?.take(64) ?: return ""
        return clean
    }

    /** How many boards can be chosen by name. The server keeps no more. */
    const val MAX_CHOSEN_SOURCES = 40

    /** What to say when boards were turned on and nothing came of it, as no more can be chosen by name. */
    const val NO_MORE_SOURCES = "Only $MAX_CHOSEN_SOURCES boards can be chosen. Turn some off first."

    /** Sanitizes and deduplicates a list of normalized feed source/board keys. */
    fun sanitizeSourceKeyList(raw: List<String>?, max: Int = MAX_CHOSEN_SOURCES): List<String> {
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

    /** Returns true when a normalized board/source key belongs to a platform with an in-app comment thread (PTT / Dcard). */
    fun sourceKeySupportsComments(sourceKey: String?): Boolean {
        val norm = normalizeSourceKey(sourceKey)
        return norm == "ptt" || norm.startsWith("ptt:") || norm == "dcard" || norm.startsWith("dcard:")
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
     * Expands bare-platform wildcards (`ptt`, `dcard`) into known sibling boards when disabling a single board.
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
        val sep = boardKey.indexOf(':')
        val barePlatform = if (sep > 0) boardKey.substring(0, sep) else ""
        // More than can be chosen, so that leaving `boardKey` out makes room for one past them.
        val known = sanitizeSourceKeyList(allKnownKeys, 200)
        if (currentSources.isEmpty()) {
            val remaining = sanitizeSourceKeyList(known.filter { it != boardKey && (barePlatform.isEmpty() || it != barePlatform) })
            return if (remaining.isEmpty()) false to emptyList() else true to remaining
        }
        val expanded = ArrayList<String>(currentSources.size + 4)
        for (key in currentSources) {
            if (key == boardKey) continue
            if (barePlatform.isNotEmpty() && key == barePlatform) {
                val prefix = "$barePlatform:"
                for (sibling in known) {
                    if (sibling.startsWith(prefix) && sibling != boardKey) expanded.add(sibling)
                }
                continue
            }
            expanded.add(key)
        }
        val remaining = sanitizeSourceKeyList(expanded)
        return if (remaining.isEmpty()) false to emptyList() else true to remaining
    }

    /**
     * Turns a batch of board/source keys (e.g. all boards in one Space) ON or OFF without clobbering
     * boards in sibling Spaces, reusing [togglePerBoardAutoSummarize] for wildcard expansion.
     */
    fun toggleBatchAutoSummarize(
        enabled: Boolean,
        selectedSources: List<String>?,
        allKnownKeys: List<String>,
        rawTargetKeys: List<String>,
        nextOn: Boolean,
    ): Pair<Boolean, List<String>> {
        if (rawTargetKeys.isEmpty()) return enabled to sanitizeSourceKeyList(selectedSources)
        val targets = sanitizeSourceKeyList(rawTargetKeys, rawTargetKeys.size)
        if (nextOn) {
            // Too many to choose by name, but it's every board there is, which is kept as "all boards".
            val chosen = (if (enabled) sanitizeSourceKeyList(selectedSources) else emptyList()) + targets
            if (chosen.toSet().size > MAX_CHOSEN_SOURCES && allKnownKeys.all { isSourceAutoSummarizeEnabled(true, chosen, it) }) {
                return true to emptyList()
            }
        }
        // Only so many are kept, so those turned off are left out before that: they'd take the places of boards elsewhere.
        val off = targets.toSet()
        val known = if (nextOn) allKnownKeys else allKnownKeys.filter { normalizeSourceKey(it) !in off }
        var state = enabled to sanitizeSourceKeyList(selectedSources)
        for (key in targets) {
            state = togglePerBoardAutoSummarize(state.first, state.second, known, key, nextOn)
        }
        return state
    }

    /** Whether turning boards on, from [enabled] and [sources] to [after], did nothing for want of room. */
    fun noRoomForSources(enabled: Boolean, sources: List<String>?, after: Pair<Boolean, List<String>>): Boolean =
        enabled && after.second.size >= MAX_CHOSEN_SOURCES && after.second == sources.orEmpty()

    /**
     * Whether the pill for all of [keys] shows as on. With no room to choose the rest by name, some on counts as all on,
     * so they can be turned off again.
     */
    fun allSourcesOn(enabled: Boolean, chosen: List<String>?, keys: List<String>): Boolean {
        val on = keys.count { isSourceAutoSummarizeEnabled(enabled, chosen, it) }
        return on > 0 && (on == keys.size || chosen.orEmpty().size >= MAX_CHOSEN_SOURCES)
    }

    // ── Zero-AI Engagement, Velocity, Signals & Ranking (Wave B #127) ───────

    /** Canonicalizes a topic label key for case-insensitive lookup (`"  #AI / ML "` -> `"ai / ml"`). */
    fun feedLabelKey(raw: String): String =
        raw.trim().replace(LEADING_HASH_RE, "").replace(MULTI_SPACE_RE, " ").take(32).lowercase()

    /** Normalizes display text for a topic label while preserving acronyms and non-Latin scripts. */
    fun normalizeFeedLabel(raw: String): String {
        val cleaned = raw.trim().replace(LEADING_HASH_RE, "").replace(MULTI_SPACE_RE, " ").take(32)
        if (cleaned.isEmpty()) return ""
        if (NON_ASCII_RE.containsMatchIn(cleaned) || UPPER_ASCII_RE.containsMatchIn(cleaned)) return cleaned
        return WORD_START_RE.replace(cleaned) { it.value.uppercase() }
    }

    /** Normalizes an author or source handle for taste weight lookup, ignoring generic anonymous placeholders. */
    fun feedAuthorKey(raw: String?): String {
        if (raw.isNullOrBlank() || FeedDisplay.isGenericAnonymousAuthor(raw)) return ""
        return raw.trim().replace(LEADING_AT_RE, "").replace(MULTI_SPACE_RE, " ").take(80).lowercase()
    }

    /**
     * Extracts a comparable raw engagement count from feed metadata, or `null` if the source has no engagement stats.
     * Matches Web's `computeRawEngagement` (including smooth continuous log10 Dcard views boost starting at 5,000).
     */
    fun computeRawEngagement(feed: CardFeedSource?): Double? {
        if (feed == null) return null
        if (feed.platform.equals("dcard", ignoreCase = true)) {
            val hasLikes = feed.dcardLikeCount != null
            val hasComments = feed.dcardCommentCount != null
            val hasCollections = feed.dcardCollectionCount != null
            val impressions = feed.dcardImpressions
            val hasImpressions = impressions != null && impressions >= 5_000L
            if (!hasLikes && !hasComments && !hasCollections && !hasImpressions) return null
            val likes = max(0, feed.dcardLikeCount ?: 0).toDouble()
            val comments = max(0, feed.dcardCommentCount ?: 0).toDouble()
            val collections = max(0, feed.dcardCollectionCount ?: 0).toDouble()
            val impressionBonus = if (hasImpressions) {
                min(95.0, max(0.0, log10(impressions!!.toDouble() / 5_000.0) * 32.0))
            } else 0.0
            return max(0.0, likes * 0.6 + comments * 0.9 + collections * 1.1 + impressionBonus)
        }
        val hasPush = feed.pttPushScore != null
        val hasComments = feed.pttCommentCount != null
        val label = feed.pttPushLabel?.trim().orEmpty()
        if (!hasPush && !hasComments && label.isEmpty()) return null

        var push = (feed.pttPushScore ?: 0).toDouble()
        if (!hasPush && label.isNotEmpty()) {
            when {
                label == "爆" -> push = 100.0
                PTT_PUSH_DIGITS_RE.matches(label) -> push = label.toDouble()
                PTT_BOO_LABEL_RE.matches(label) -> {
                    push = if (label.equals("XX", ignoreCase = true)) -100.0 else -(label[1].digitToInt() * 10.0)
                }
                !hasComments -> return null
            }
        }
        val comments = if (hasComments) max(0, feed.pttCommentCount ?: 0).toDouble() else max(0.0, push)
        if (push <= -10.0) return push
        return max(0.0, push * 0.75 + comments * 0.45)
    }

    /** Hacker-News-style time-decayed engagement velocity (`(engagement + 1) / (ageHours + 2)^1.45`). */
    fun computePostVelocity(engagement: Double, ageMs: Long): Double {
        if (!engagement.isFinite()) return 0.0
        val ageHours = max(0L, ageMs).toDouble() / 3_600_000.0
        val denom = (ageHours + 2.0).pow(1.45)
        return if (engagement < 0.0) engagement / denom else (engagement + 1.0) / denom
    }

    /** Builds per-source median velocity baselines blended with board priors. */
    fun buildSourceVelocityBaselines(cards: List<Card>, now: Long): Map<String, Double> {
        val buckets = HashMap<String, MutableList<Double>>()
        for (card in cards) {
            if (card.feed == null || card.deleted || card.archived || card.template) continue
            val eng = computeRawEngagement(card.feed) ?: continue
            if (eng < 0.0) continue
            val key = feedSourceKey(card.feed)
            if (key.isEmpty()) continue
            val ageMs = max(0L, now - card.createdAt)
            buckets.getOrPut(key) { ArrayList() }.add(computePostVelocity(eng, ageMs))
        }
        val baselines = HashMap<String, Double>(buckets.size)
        for ((key, list) in buckets) {
            val prior = SOURCE_VELOCITY_PRIORS[key] ?: 2.0
            if (list.size < 3) {
                baselines[key] = prior
                continue
            }
            list.sort()
            val mid = list[list.size / 2]
            val weight = min(0.8, list.size.toDouble() / 10.0)
            baselines[key] = max(0.35, mid * weight + prior * (1.0 - weight))
        }
        return baselines
    }

    /** Scores how fast a post is rising relative to its board baseline (`-8..+20`). */
    fun scoreVelocityBoost(card: Card, baselines: Map<String, Double>?, now: Long): Pair<Int, String?> {
        val eng = computeRawEngagement(card.feed) ?: return 0 to null
        val ageMs = max(0L, now - card.createdAt)
        val v = computePostVelocity(eng, ageMs)
        if (eng <= -10.0) {
            val penalty = max(-8, (eng / 10.0).roundToInt())
            return penalty to if (penalty <= -3) "Heavily downvoted on source" else null
        }
        val key = feedSourceKey(card.feed)
        val baseline = baselines?.get(key) ?: SOURCE_VELOCITY_PRIORS[key] ?: 2.0
        val ratio = v / max(0.25, baseline)
        val rawDelta = (ln(max(0.25, ratio)) / LN2) * 7.5
        val delta = rawDelta.coerceIn(-3.0, 20.0).roundToInt()
        if (delta >= 7) {
            val board = card.feed?.pttBoard?.trim()?.takeIf { it.isNotEmpty() }
                ?: if (card.feed?.platform.equals("dcard", ignoreCase = true)) {
                    DcardParser.forumDisplayName(card.feed?.dcardForum, card.feed?.dcardForumName)
                } else null
            return delta to (if (!board.isNullOrEmpty()) "Fast rising in $board" else "Fast rising")
        }
        if (delta >= 3) return delta to "Heating up"
        return delta to null
    }

    /**
     * Deterministic zero-AI content kind classifier matching Web's `inferDeterministicFeedKind`:
     * `visual` (feed images, attached photo nodes, short-media links, or YouTube URL) > `deep-dive` (>= 700 chars) > `opinion` (>= 15 comments or discussion title) > `null`.
     */
    fun inferDeterministicFeedKind(card: Card): String? {
        val feed = card.feed ?: return null
        val text = Doc.plainText(card.content)
        val hasVisual = feed.images.isNotEmpty() ||
            Doc.media(card.content).any { it is Doc.Media.Photo } ||
            ShortMediaLink.extractFromDocs(listOf(card.content), maxLinks = 1, extraTexts = listOf(card.title)).isNotEmpty() ||
            YOUTUBE_URL_RE.containsMatchIn(text)
        if (hasVisual) return "visual"
        if (text.trim().length >= 700) return "deep-dive"
        val comments = feed.dcardCommentCount ?: feed.pttCommentCount ?: 0
        if (comments >= 15 || DISCUSSION_TITLE_RE.containsMatchIn(card.title)) return "opinion"
        return null
    }

    /** Deterministic zero-AI label fallback: reuses native Dcard `#topics` (normalized & deduped, max 6). */
    fun inferDeterministicFeedLabels(card: Card): List<String> {
        val topics = card.feed?.dcardTopics
        if (topics.isNullOrEmpty()) return emptyList()
        val out = ArrayList<String>(minOf(topics.size, 6))
        val seen = HashSet<String>()
        for (t in topics) {
            val label = normalizeFeedLabel(t)
            val key = feedLabelKey(label)
            if (label.isEmpty() || key.isEmpty() || !seen.add(key)) continue
            out.add(label)
            if (out.size >= 6) break
        }
        return out
    }

    /** Merges optional AI enrichment with deterministic zero-AI fallback kind & native Dcard `#topics` labels. */
    fun effectiveFeedCardSignals(card: Card, ai: FeedCardAi?): EffectiveFeedSignals {
        val aiLabels = ai?.labels?.takeIf { it.isNotEmpty() }
        val labels = aiLabels ?: inferDeterministicFeedLabels(card)
        val kind = ai?.kind?.takeIf { it.isNotBlank() } ?: inferDeterministicFeedKind(card)
        return EffectiveFeedSignals(
            labels = labels,
            kind = kind,
            entities = ai?.entities.orEmpty(),
        )
    }

    class InterestTerm(val text: String) {
        // JavaScript's `\b`: a Chinese character isn't part of a word, so "AI" is one in "台積電AI", and isn't in "main".
        private val word = if (ASCII_ONLY_RE.matches(text)) {
            Regex("$ASCII_WORD_EDGE${Regex.escape(text)}$ASCII_WORD_EDGE", RegexOption.IGNORE_CASE)
        } else null

        fun matches(hay: String): Boolean = word?.containsMatchIn(hay) ?: hay.contains(text)
    }

    data class InterestTerms(val positive: List<InterestTerm>, val negative: List<InterestTerm>)

    fun interestTerms(prompt: String): InterestTerms {
        val positive = ArrayList<String>()
        val negative = ArrayList<String>()
        val cleaned = prompt.trim().lowercase()
        for (clause in if (cleaned.isEmpty()) emptyList() else cleaned.split(CLAUSE_SPLIT_RE)) {
            val isNeg = NEG_CLAUSE_RE.containsMatchIn(clause)
            val target = if (isNeg) negative else positive
            for (rawTok in clause.split(TOKEN_SPLIT_RE)) {
                val tok = rawTok.replace(TOKEN_TRIM_RE, "")
                if (tok.length < 2 || tok in PROMPT_STOPWORDS) continue
                if (tok !in target && target.size < 24) target.add(tok)
            }
        }
        return InterestTerms(positive.map(::InterestTerm), negative.map(::InterestTerm))
    }

    /** What was liked and disliked before, as numbers. */
    class TasteVectors(val liked: ByteArray? = null, val disliked: ByteArray? = null)

    private fun scoreSemanticAffinity(vector: ByteArray?, taste: TasteVectors): Pair<Int, String?> {
        if (vector == null) return 0 to null
        fun similarity(other: ByteArray?) = other?.takeIf { it.size == vector.size }?.let { PhotoVision.cosineSimilarity(vector, it) }
        val pos = similarity(taste.liked)
        val neg = similarity(taste.disliked)
        val raw = when {
            pos != null && neg != null -> (pos - neg) * 58 + (pos - 0.48) * 18
            pos != null -> (pos - 0.46) * 55
            neg != null -> -(neg - 0.46) * 52
            else -> return 0 to null
        }
        val delta = raw.coerceIn(-16.0, 20.0).roundToInt()
        if (abs(delta) < 3) return 0 to null
        return delta to if (delta > 0) "Semantically similar to posts you read" else "Similar to posts you skipped"
    }

    /** Normalizes a learned keyword key (`" TSMC "` -> `"tsmc"`, `"台積電"` -> `"台積電"`). */
    fun normalizeFeedKeyword(raw: String?): String {
        val clean = raw?.trim()?.replace(LEADING_HASH_AT_RE, "")?.replace(MULTI_SPACE_RE, " ")?.lowercase()?.take(28) ?: return ""
        if (clean.length < 2 || PURE_DIGITS_RE.matches(clean) || clean in KEYWORD_STOPWORDS) return ""
        if (ASCII_ONLY_RE.matches(clean) && clean.length == 2 && clean !in SHORT_ASCII_ALLOWLIST) return ""
        return clean
    }

    /** Extracts up to 10 high-signal bilingual keywords from a post's title, AI entities, and labels. */
    fun extractFeedKeywords(
        title: String?,
        entities: List<String> = emptyList(),
        labels: List<String> = emptyList(),
    ): List<String> {
        val out = ArrayList<String>(10)
        val seen = HashSet<String>()
        fun add(raw: String) {
            if (out.size >= 10) return
            val k = normalizeFeedKeyword(raw)
            if (k.isNotEmpty() && seen.add(k)) out.add(k)
        }
        for (ent in entities) add(ent)
        for (lbl in labels) add(lbl)
        val cleanTitle = title.orEmpty()
            .trim()
            .replace(REPLY_PREFIX_RE, "")
            .replace(PTT_TITLE_BRACKET_RE, "")
            .replace(URL_STRIP_RE, " ")
            .trim()
        if (cleanTitle.isEmpty()) return out
        for (m in ENGLISH_TOKEN_RE.findAll(cleanTitle)) {
            val tok = m.value.replace(TRAILING_TOKEN_PUNCT_RE, "")
            if (tok.length >= 2) add(tok)
        }
        for (m in CJK_RUN_RE.findAll(cleanTitle)) {
            val run = m.value
            if (run.length <= 4) {
                add(run)
            } else {
                add(run.substring(0, 3))
                add(run.substring(0, 2))
                add(run.substring(run.length - 2))
            }
        }
        return out
    }

    /** Scores a post against a user's learned title/entity/label keywords (`-14..+18`), matching Web `scoreKeywordAffinity`. */
    fun scoreKeywordAffinity(
        title: String,
        entities: List<String>,
        labels: List<String>,
        learnedKeywords: Map<String, Double>,
    ): Pair<Int, String?> {
        if (learnedKeywords.isEmpty()) return 0 to null
        val extracted = extractFeedKeywords(title, entities, labels)
        if (extracted.isEmpty()) return 0 to null
        var sum = 0.0
        var bestDelta = 0.0
        var bestWord = ""
        for (kw in extracted) {
            val w = learnedKeywords[kw] ?: continue
            if (w == 0.0) continue
            val d = w * 9.0
            sum += d
            if (abs(d) > abs(bestDelta)) {
                bestDelta = d
                bestWord = kw
            }
        }
        val delta = sum.coerceIn(-14.0, 18.0).roundToInt()
        if (abs(delta) < 2 || bestWord.isEmpty()) return 0 to null
        return delta to if (delta > 0) "Matches \"$bestWord\" you read" else "Often skipped \"$bestWord\""
    }

    /** A board's likes and skips as they count now: half as much for each 30 days since it was last read. */
    internal fun decayed(stat: FeedSourceStat, now: Long): Pair<Double, Double> {
        val elapsedDays = if (stat.seenAt > 0L) max(0.0, (now - stat.seenAt).toDouble() / DAY_MS) else 0.0
        val decay = if (elapsedDays > 0.0) 0.5.pow(elapsedDays / 30.0) else 1.0
        return BANDIT_PRIOR_A + (stat.a - BANDIT_PRIOR_A) * decay to BANDIT_PRIOR_B + (stat.b - BANDIT_PRIOR_B) * decay
    }

    /** What was learned about each board, from -2 to 2, as Feed algorithm's chips show it. Those that say too little are left out. */
    fun learnedSourceScores(stats: Map<String, FeedSourceStat>, now: Long): Map<String, Double> = buildMap {
        for ((key, stat) in stats) {
            val (a, b) = decayed(stat, now)
            if (a + b <= 4.2) continue
            val score = floor((a / (a + b) - 0.5) * 400 + 0.5) / 100
            if (abs(score) >= 0.08) put(key, score)
        }
    }

    private fun scoreSourceBandit(
        sourceKey: String,
        stats: Map<String, FeedSourceStat>,
        explicitWeights: Map<String, Double>,
        now: Long,
    ): Pair<Int, String?> {
        val key = normalizeSourceKey(sourceKey)
        if (key.isEmpty()) return 0 to null
        val explicit = explicitWeights[key] ?: 0.0
        val explicitDelta = explicit * 12.0
        val stat = stats[key]
        var banditDelta = 0.0
        var affinity = 0.0
        if (stat != null) {
            val (a, b) = decayed(stat, now)
            val total = a + b
            val mean = a / total
            affinity = (mean - 0.5) * 26.0
            val ucb = if (explicit < 0.0) 0.0
            else min(4.0, sqrt(1.5 / max(4.0, total)) * 3.0) * (if (mean >= 0.45) 1.0 else 0.0)
            banditDelta = (affinity + ucb).coerceIn(-13.0, 15.0)
        }
        val totalDelta = (explicitDelta + banditDelta).coerceIn(-36.0, 36.0).roundToInt()
        if (abs(totalDelta) < 2) return 0 to null
        val label = formatSourceKeyLabel(key).ifBlank { key }
        return when {
            explicit != 0.0 -> totalDelta to if (explicit > 0.0) "Boosted $label" else "Dialed down $label"
            totalDelta > 0 -> totalDelta to if (affinity >= 2.0) "You often read $label" else "Exploring $label"
            else -> totalDelta to "Less engaged with $label"
        }
    }

    /**
     * Transparently scores a feed card for `For You` mode (matching Web's `scoreFeedCard`):
     * works identically with or without AI enrichment via zero-AI engagement velocity, deterministic kind,
     * native Dcard `#topics`, explicit/learned taste weights, and interest prompt terms.
     */
    fun scoreFeedCard(
        card: Card,
        ai: FeedCardAi?,
        profile: FeedTasteProfile,
        vote: Int,
        now: Long,
        velocityBaselines: Map<String, Double>? = null,
        terms: InterestTerms = interestTerms(profile.interestPrompt),
        vector: ByteArray? = null,
        taste: TasteVectors = TasteVectors(),
    ): ScoredFeedCard {
        val reasons = ArrayList<FeedRankReason>(6)
        val quality = (ai?.quality ?: 3).coerceIn(1, 5)
        var score = quality * 14.0
        if (ai != null) {
            if (quality >= 4) reasons.add(FeedRankReason("High signal ($quality/5)", (quality - 3) * 14))
            else if (quality <= 2) reasons.add(FeedRankReason("Low signal ($quality/5)", (quality - 3) * 14))
        }

        val ageMs = max(0L, now - card.createdAt)
        val freshness = 28.0 * 0.5.pow(ageMs.toDouble() / HALF_LIFE_MS)
        score += freshness
        if (ageMs <= 6L * 3_600_000L) reasons.add(FeedRankReason("Fresh", freshness.roundToInt()))

        val inferredSignals = effectiveFeedCardSignals(card, ai)
        inferredSignals.kind?.let { kind ->
            val expKind = profile.kindWeights[kind] ?: 0.0
            val lrnKind = profile.learnedKinds[kind] ?: 0.0
            val defaultKind = if (expKind == 0.0) when (kind) {
                "promo" -> -12.0
                "deep-dive" -> 4.0
                else -> 0.0
            } else 0.0
            val kindDelta = expKind * 11.0 + lrnKind * 6.0 + defaultKind
            if (abs(kindDelta) >= 2.0) {
                score += kindDelta
                reasons.add(FeedRankReason(FEED_KIND_LABELS[kind] ?: kind, kindDelta.roundToInt()))
            }
        }

        if (inferredSignals.labels.isNotEmpty()) {
            var bestLabelDelta = 0.0
            var bestLabelName = ""
            var labelSum = 0.0
            val seenKeys = HashSet<String>()
            for (lbl in inferredSignals.labels) {
                val k = feedLabelKey(lbl)
                if (k.isEmpty() || !seenKeys.add(k)) continue
                val exp = profile.labelWeights[k] ?: 0.0
                val lrn = profile.learnedLabels[k] ?: 0.0
                val d = exp * 13.0 + lrn * 8.0
                labelSum += d
                if (abs(d) > abs(bestLabelDelta)) {
                    bestLabelDelta = d
                    bestLabelName = lbl
                }
            }
            val cappedLabelSum = labelSum.coerceIn(-45.0, 45.0)
            score += cappedLabelSum
            if (bestLabelName.isNotEmpty() && abs(cappedLabelSum) >= 2.0 && sign(bestLabelDelta) == sign(cappedLabelSum)) {
                reasons.add(FeedRankReason("#$bestLabelName", bestLabelDelta.roundToInt()))
            }
        }

        val authorKey = feedAuthorKey(card.feed?.author ?: card.feed?.source)
        if (authorKey.isNotEmpty()) {
            val expA = profile.authorWeights[authorKey] ?: 0.0
            val lrnA = profile.learnedAuthors[authorKey] ?: 0.0
            val authorDelta = expA * 12.0 + lrnA * 7.0
            if (abs(authorDelta) >= 2.0) {
                score += authorDelta
                val display = card.feed?.author?.takeIf { it.isNotBlank() } ?: card.feed?.source ?: authorKey
                reasons.add(FeedRankReason(display, authorDelta.roundToInt()))
            }
        }

        if (terms.positive.isNotEmpty() || terms.negative.isNotEmpty()) {
            val hay = (listOf(card.title, ai?.summary.orEmpty()) + inferredSignals.labels + inferredSignals.entities +
                listOf(card.feed?.author.orEmpty(), Doc.plainText(card.content).take(400))).joinToString(" ").lowercase()
            terms.positive.firstOrNull { it.matches(hay) }?.let {
                score += 14.0
                reasons.add(FeedRankReason("Matches \"${it.text}\"", 14))
            }
            terms.negative.firstOrNull { it.matches(hay) }?.let {
                score -= 18.0
                reasons.add(FeedRankReason("Avoids \"${it.text}\"", -18))
            }
        }

        when (vote) {
            1 -> {
                score += 18.0
                reasons.add(FeedRankReason("Liked", 18))
            }
            -1 -> {
                score -= 38.0
                reasons.add(FeedRankReason("Downvoted", -38))
            }
        }
        if ((card.pinnedAt ?: 0L) > 0L) {
            score += 10.0
            reasons.add(FeedRankReason("Pinned", 10))
        }

        val (velDelta, velReason) = scoreVelocityBoost(card, velocityBaselines, now)
        if (velDelta != 0) {
            score += velDelta
            if (velReason != null) reasons.add(FeedRankReason(velReason, velDelta))
        }

        val srcKey = feedSourceKey(card.feed)
        if (srcKey.isNotEmpty()) {
            val (banditDelta, banditReason) = scoreSourceBandit(srcKey, profile.sourceStats, profile.sourceWeights, now)
            if (banditDelta != 0) {
                score += banditDelta
                if (banditReason != null) reasons.add(FeedRankReason(banditReason, banditDelta))
            }
        }

        if (profile.learnedKeywords.isNotEmpty()) {
            val (kwDelta, kwReason) = scoreKeywordAffinity(
                title = card.title,
                entities = inferredSignals.entities,
                labels = inferredSignals.labels,
                learnedKeywords = profile.learnedKeywords,
            )
            if (kwDelta != 0) {
                score += kwDelta
                if (kwReason != null) reasons.add(FeedRankReason(kwReason, kwDelta))
            }
        }

        val (semDelta, semReason) = scoreSemanticAffinity(vector, taste)
        if (semDelta != 0) {
            score += semDelta
            if (semReason != null) reasons.add(FeedRankReason(semReason, semDelta))
        }

        reasons.sortWith(compareByDescending<FeedRankReason> { abs(it.delta) }.thenBy { it.text })
        return ScoredFeedCard(card = card, score = score.roundToInt(), reasons = reasons.take(4))
    }

    /**
     * Lightweight zero-AI feed ranking score used for Feed Space sidebar previews (matching Web's `scoreFeedPreviewCard`).
     */
    fun scoreFeedPreviewCard(card: Card, now: Long): Double {
        val ageMs = max(0L, now - card.createdAt)
        val freshness = 28.0 * 0.5.pow(ageMs.toDouble() / PREVIEW_HALF_LIFE_MS)
        val pinned = if ((card.pinnedAt ?: 0L) > 0L) 10.0 else 0.0
        val rawEng = computeRawEngagement(card.feed)
        val engagement = if (rawEng != null) {
            min(26.0, ln(1.0 + max(0.0, computePostVelocity(rawEng, ageMs))) * 7.0)
        } else 0.0
        return freshness + pinned + engagement
    }

    private val TRADITIONAL_ONLY_HAN =
        "這為說時會來國學對點體經發現車門開問關無與從實進還後裡給讓應當網電廣臺灣機過動買賣話讀寫記聽見長萬兩書專區討論報聞標題圖連結評覆網轉關薦遊電樂資價漲業個們麼沒產數據設計華軟樣種場總認變聯際運億錢".toSet()
    private val SIMPLIFIED_ONLY_HAN =
        "这为说时会来国学对点体经发现车门开问关无与从实进还后里给让应当网电广台湾机过动买卖话读写记听见长万两书专区讨论报闻标题图连结评复转荐游乐资价涨业个们么没产数据设计华软样种场总认变联际运亿钱".toSet()

    /**
     * Detects a feed post's language from platform, script, CJK variant, and URL TLD,
     * matching Web's `detectFeedPostLang` in `src/domain/feedDigest.ts`.
     */
    fun detectFeedPostLang(
        platform: String? = null,
        title: String? = null,
        text: String? = null,
        url: String? = null,
        deviceLang: String? = null,
    ): String? {
        val plat = platform?.trim()?.lowercase().orEmpty()
        if (plat == "ptt" || plat == "dcard") return "zh-Hant"
        val sample = buildString {
            if (!title.isNullOrBlank()) append(title).append(' ')
            if (!text.isNullOrBlank()) append(text.take(600))
        }.replace(URL_STRIP_RE, " ")
        var kana = 0
        var hangul = 0
        var han = 0
        var trad = 0
        var simp = 0
        for (ch in sample) {
            val cp = ch.code
            when {
                cp in 0x3040..0x30FF -> kana++
                cp in 0xAC00..0xD7AF -> hangul++
                cp in 0x4E00..0x9FFF -> {
                    han++
                    if (ch in TRADITIONAL_ONLY_HAN) trad++
                    if (ch in SIMPLIFIED_ONLY_HAN) simp++
                }
            }
        }
        if (kana >= 3) return "ja"
        if (hangul >= 3) return "ko"
        if (han >= 4) {
            if (simp > trad) return "zh-Hans"
            if (trad > simp) return "zh-Hant"
            val host = runCatching { url?.let { URI(it.trim()).host?.lowercase()?.trimEnd('.') } }.getOrNull().orEmpty()
            if (host.endsWith(".cn")) return "zh-Hans"
            if (host.endsWith(".tw") || host.endsWith(".hk") || host.endsWith(".mo")) return "zh-Hant"
            val dev = SpaceFeedSettings.canonicalFeedLang(deviceLang)
            return if (dev == "zh-Hans") "zh-Hans" else "zh-Hant"
        }
        return null
    }

    /**
     * Deterministic per-card AI summary language resolution matching Web's `resolveFeedCardSummaryLang`.
     */
    fun resolveFeedCardSummaryLang(
        spaceSummaryLang: String? = null,
        profileLang: String? = null,
        deviceLang: String? = null,
        platform: String? = null,
        title: String? = null,
        text: String? = null,
        url: String? = null,
        fallback: String = "en",
    ): String {
        val spaceNorm = SpaceFeedSettings.canonicalFeedLang(spaceSummaryLang)
        if (spaceNorm.isNotEmpty() && spaceNorm != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO) return spaceNorm
        val devExplicit = SpaceFeedSettings.canonicalFeedLang(deviceLang)
            .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO }
        val fallbackNorm = SpaceFeedSettings.canonicalFeedLang(fallback)
            .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO } ?: "en"
        if (spaceNorm == SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO) {
            return detectFeedPostLang(platform, title, text, url, deviceLang) ?: devExplicit ?: fallbackNorm
        }
        val profileNorm = SpaceFeedSettings.canonicalFeedLang(profileLang)
        if (profileNorm.isNotEmpty() && profileNorm != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO) return profileNorm
        return detectFeedPostLang(platform, title, text, url, deviceLang) ?: devExplicit ?: fallbackNorm
    }

    fun resolveFeedCardSummaryLang(
        spaceSummaryLang: String?,
        profileLang: String?,
        deviceLang: String?,
        card: Card,
        fallback: String = "en",
    ): String = resolveFeedCardSummaryLang(
        spaceSummaryLang = spaceSummaryLang,
        profileLang = profileLang,
        deviceLang = deviceLang,
        platform = card.feed?.platform,
        title = card.displayTitle,
        text = Doc.plainText(card.content).take(600),
        url = card.feed?.url,
        fallback = fallback,
    )

    /**
     * Deterministic space-level default AI summary language (used for Ask My Feed, Briefing, and UI preview labels),
     * matching Web's `resolveFeedSpaceDefaultLang`.
     */
    fun resolveFeedSpaceDefaultLang(
        spaceSummaryLang: String? = null,
        profileLang: String? = null,
        deviceLang: String? = null,
        platforms: Collection<String> = emptyList(),
        fallback: String = "en",
    ): String {
        val spaceNorm = SpaceFeedSettings.canonicalFeedLang(spaceSummaryLang)
        if (spaceNorm.isNotEmpty() && spaceNorm != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO) return spaceNorm
        if (spaceNorm != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO) {
            val profileNorm = SpaceFeedSettings.canonicalFeedLang(profileLang)
            if (profileNorm.isNotEmpty() && profileNorm != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO) return profileNorm
        }
        val cleanPlatforms = platforms.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        if (cleanPlatforms.isNotEmpty() && cleanPlatforms.all { it == "ptt" || it == "dcard" }) {
            return "zh-Hant"
        }
        val devExplicit = SpaceFeedSettings.canonicalFeedLang(deviceLang)
            .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO }
        val fallbackNorm = SpaceFeedSettings.canonicalFeedLang(fallback)
            .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO } ?: "en"
        return devExplicit ?: fallbackNorm
    }

    /**
     * Computes local topic label trends (last 24h vs previous 6-day daily average) for the Newsroom Trend Radar.
     */
    fun computeLabelTrends(
        cards: List<Card>,
        cardAiById: Map<String, FeedCardAi>,
        nowMs: Long = System.currentTimeMillis(),
        maxTrends: Int = 8,
    ): List<FeedLabelTrend> {
        val recentWindowMs = 24L * 3_600_000L
        val baselineWindowMs = 7L * 24L * 3_600_000L
        val recentCounts = LinkedHashMap<String, Int>()
        val baselineCounts = LinkedHashMap<String, Int>()
        val displayLabel = LinkedHashMap<String, String>()
        for (card in cards) {
            val age = nowMs - card.createdAt
            if (age < 0L || age > baselineWindowMs) continue
            val signals = effectiveFeedCardSignals(card, cardAiById[card.id])
            val seenInCard = HashSet<String>()
            for (raw in signals.labels) {
                val key = feedLabelKey(raw)
                if (key.isEmpty() || !seenInCard.add(key)) continue
                displayLabel.putIfAbsent(key, raw.trim())
                if (age <= recentWindowMs) {
                    recentCounts[key] = (recentCounts[key] ?: 0) + 1
                } else {
                    baselineCounts[key] = (baselineCounts[key] ?: 0) + 1
                }
            }
        }
        val out = ArrayList<FeedLabelTrend>()
        for ((key, recent) in recentCounts) {
            if (recent <= 0) continue
            val baseTotal = baselineCounts[key] ?: 0
            val dailyBase = baseTotal / 6.0
            val pct = if (baseTotal == 0) {
                if (recent >= 2) null else 0
            } else {
                (((recent - dailyBase) / dailyBase) * 100.0).roundToInt()
            }
            out.add(
                FeedLabelTrend(
                    label = displayLabel[key] ?: key,
                    recentCount = recent,
                    baselineCount = baseTotal,
                    changePct = pct,
                ),
            )
        }
        out.sortWith(
            compareByDescending<FeedLabelTrend> { it.changePct == null }
                .thenByDescending { it.changePct ?: Int.MAX_VALUE }
                .thenByDescending { it.recentCount }
                .thenBy { it.label.lowercase() },
        )
        return out.take(maxTrends)
    }

    /**
     * Picks the best preview card for a Feed Space sidebar row:
     * - Excludes `viewOnce`, `isService`, sensitive posts (against both space settings and home vault settings), and soft-muted posts
     * - Prefers unread posts (`id !in readFeedIds`) when any exist
     * - In `"latest"` mode, picks newest `createdAt`
     * - In `"for-you"` mode, prefers [rememberedTopCardId] if present in the candidate pool, else max [scoreFeedPreviewCard] (tie-break: newer `createdAt`)
     * - Reports `allSensitiveHidden = true` when live posts exist but every non-service/non-viewOnce post was filtered out as sensitive.
     */
    fun pickTopFeedCard(
        cards: List<Card>,
        vault: Vault,
        readFeedIds: Set<String>,
        rememberedTopCardId: String? = null,
        vaultById: Map<String, Vault> = emptyMap(),
        now: Long = System.currentTimeMillis(),
    ): FeedPreviewPick {
        val spaceSettings = vault.chat?.feed
        var newestLiveAt = 0L
        var hadSensitive = false
        val eligible = ArrayList<Card>()
        for (card in cards) {
            if (card.createdAt > newestLiveAt) newestLiveAt = card.createdAt
            if (card.viewOnce || card.isService) continue
            val homeSettings = vaultById[card.vaultId]?.chat?.feed
            val sensitive = SpaceFeedSettings.isFeedCardSensitive(card.feed, spaceSettings) ||
                (homeSettings !== spaceSettings && SpaceFeedSettings.isFeedCardSensitive(card.feed, homeSettings))
            if (sensitive) {
                hadSensitive = true
                continue
            }
            if (FeedDisplay.feedMuteReason(card, spaceSettings) != null) continue
            eligible.add(card)
        }
        if (eligible.isEmpty()) {
            return FeedPreviewPick(card = null, allSensitiveHidden = hadSensitive, newestLiveAt = newestLiveAt)
        }
        val unread = eligible.filter { it.id !in readFeedIds }
        val pool = if (unread.isNotEmpty()) unread else eligible
        val picked = if (spaceSettings?.defaultMode == "latest") {
            pool.maxByOrNull { it.createdAt }
        } else {
            val remembered = rememberedTopCardId?.let { topId -> pool.firstOrNull { it.id == topId } }
            remembered ?: pool.maxWithOrNull(
                compareBy<Card> { scoreFeedPreviewCard(it, now) }.thenBy { it.createdAt },
            )
        }
        return FeedPreviewPick(card = picked, allSensitiveHidden = false, newestLiveAt = newestLiveAt)
    }
}
