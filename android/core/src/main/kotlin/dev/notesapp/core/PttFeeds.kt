package dev.notesapp.core

import kotlinx.serialization.Serializable
import java.net.URI

data class PttBoardPreset(val board: String, val label: String, val category: String) {
    /** Its name and what it's about, said once where they're the same (NBA). */
    val shown: String get() = if (label == board) board else "$board $label"
}

data class FeedSourcePreset(
    val id: String,
    val mode: String, // "ptt" | "dcard" | "rss" | "reddit" | "push"
    val platform: String,
    val name: String,
    val subtitle: String,
    val badge: String,
    val defaultSpaceName: String,
)

data class PttCommentMedia(val images: List<String>, val youtubeUrls: List<String>)

enum class PttPushTone { BOOM, HOT, WARM, BOO, NEUTRAL }

object PttFeeds {
    val BOARD_PRESETS: List<PttBoardPreset> = listOf(
        PttBoardPreset("Gossiping", "八卦", "熱門"),
        PttBoardPreset("Stock", "股板", "理財"),
        PttBoardPreset("Soft_Job", "軟體工作", "科技"),
        PttBoardPreset("Tech_Job", "科技業", "科技"),
        PttBoardPreset("C_Chat", "西洽 ACG", "娛樂"),
        PttBoardPreset("Lifeismoney", "省錢", "生活"),
        PttBoardPreset("MobileComm", "手機通訊", "科技"),
        PttBoardPreset("NBA", "NBA", "運動"),
        PttBoardPreset("Baseball", "棒球", "運動"),
        PttBoardPreset("Beauty", "表特", "熱門"),
        PttBoardPreset("Japan_Travel", "日旅", "旅遊"),
        PttBoardPreset("home-sale", "房板", "理財"),
    )

    val MIN_PUSH_OPTIONS: List<Pair<Int, String>> = listOf(
        0 to "All posts",
        10 to "≥ 10 推",
        30 to "≥ 30 推",
        50 to "≥ 50 推",
        100 to "爆 (100+ 推)",
    )

    val COMMON_TAGS: List<String> = listOf("情報", "新聞", "討論", "標的", "心得", "問卦", "請益", "爆卦", "LIVE", "正妹")

    val FEED_SOURCE_CATALOG: List<FeedSourcePreset> = listOf(
        FeedSourcePreset("ptt", "ptt", "ptt", "PTT 批踢踢", "Taiwan BBS boards with live 推文", "Zero-login", "PTT"),
        FeedSourcePreset("dcard", "dcard", "dcard", "Dcard 低卡", "Taiwan Dcard forums with likes and comments", "Extension / RSSHub", "Dcard"),
        FeedSourcePreset("rss", "rss", "rss", "RSS / Website", "Blogs, Substacks, news, or RSSHub", "Auto-discover", "News"),
        FeedSourcePreset("youtube", "rss", "youtube", "YouTube", "Channel page or Atom feed", "Zero-login", "YouTube"),
        FeedSourcePreset("reddit", "reddit", "reddit", "Reddit", "Public subreddit RSS feed", "Zero-login", "Reddit"),
        FeedSourcePreset("ptt-live", "push", "ptt", "PTT 即時 BBS", "Zero-lag PyPtt bridge with your PTT account", "Real-time", "PTT Live"),
        FeedSourcePreset("instagram", "push", "instagram", "Instagram", "Browser extension or instagrapi bridge", "Push bridge", "Instagram"),
        FeedSourcePreset("threads", "push", "threads", "Threads", "Browser extension", "Push bridge", "Threads"),
        FeedSourcePreset("x", "push", "x", "X (Twitter)", "Browser extension or twikit bridge", "Push bridge", "X"),
        FeedSourcePreset("facebook", "push", "facebook", "Facebook", "Browser extension", "Push bridge", "Facebook"),
    )

    private val BARE_SUBREDDIT_RE = Regex("^(?:/?r/)?([A-Za-z0-9][A-Za-z0-9_]{1,29})/?$", RegexOption.IGNORE_CASE)
    private val REDDIT_PATH_RE = Regex("^/r/([A-Za-z0-9][A-Za-z0-9_]{1,29})(?:/|$)", RegexOption.IGNORE_CASE)
    private val REDDIT_HOSTS = setOf(
        "reddit.com",
        "www.reddit.com",
        "old.reddit.com",
        "new.reddit.com",
        "sh.reddit.com",
        "m.reddit.com",
    )
    private val YOUTUBE_HOSTS = setOf("youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be")
    private val URI_SCHEME_RE = Regex("^[A-Za-z][A-Za-z0-9+.-]*:")
    private val YOUTUBE_HANDLE_RE = Regex("^@[A-Za-z0-9._-]{2,40}$")

    fun normalizeRedditSubreddit(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        BARE_SUBREDDIT_RE.matchEntire(trimmed)?.let { return it.groupValues[1] }
        if (URI_SCHEME_RE.containsMatchIn(trimmed) && !trimmed.startsWith("http://", true) && !trimmed.startsWith("https://", true)) {
            return null
        }
        val withScheme = if (trimmed.startsWith("http://", true) || trimmed.startsWith("https://", true)) trimmed else "https://$trimmed"
        val uri = runCatching { URI(withScheme) }.getOrNull() ?: return null
        if (uri.userInfo != null) return null
        val host = uri.host?.lowercase() ?: return null
        if (host !in REDDIT_HOSTS) return null
        return REDDIT_PATH_RE.find(uri.rawPath ?: "")?.groupValues?.getOrNull(1)
    }

    fun normalizeFeedUrl(raw: String, presetId: String = "rss"): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val candidate = when {
            presetId == "youtube" && YOUTUBE_HANDLE_RE.matches(trimmed) -> "https://www.youtube.com/$trimmed"
            URI_SCHEME_RE.containsMatchIn(trimmed) -> trimmed
            else -> "https://$trimmed"
        }
        val safe = safeHttpUrl(candidate) ?: return null
        val uri = runCatching { URI(safe) }.getOrNull() ?: return null
        val host = uri.host?.lowercase() ?: return null
        if (!host.contains('.')) return null
        if (presetId == "youtube" && host !in YOUTUBE_HOSTS) return null
        return safe
    }

    /** The boards picked and typed, each once, and the first typed one that isn't a board. */
    fun boardChoice(picked: List<String>, typed: String): Pair<List<String>, String?> {
        val parts = typed.split(Regex("[,，\\s]+")).filter { it.isNotEmpty() }
        return (picked + parts).mapNotNull(::normalizeBoardName).distinctBy { it.lowercase() } to parts.firstOrNull { normalizeBoardName(it) == null }
    }

    /** The name offered for a space of one website, channel or subreddit. PTT's and Dcard's go by their boards (`FeedSpaceChoice`). */
    internal fun suggestFeedSpaceName(presetId: String, url: String = "", subreddit: String = ""): String {
        val preset = FEED_SOURCE_CATALOG.firstOrNull { it.id == presetId } ?: FEED_SOURCE_CATALOG.first()
        return when (preset.mode) {
            "reddit" -> normalizeRedditSubreddit(subreddit)?.let { "r/$it" } ?: preset.defaultSpaceName
            "rss" -> {
                val trimmed = url.trim()
                if (trimmed.isEmpty()) preset.defaultSpaceName
                else if (preset.id == "youtube" && YOUTUBE_HANDLE_RE.matches(trimmed)) "YouTube $trimmed"
                else {
                    val normalized = normalizeFeedUrl(trimmed, preset.id) ?: return preset.defaultSpaceName
                    val uri = runCatching { URI(normalized) }.getOrNull()
                    if (preset.id == "youtube") {
                        val handle = Regex("^/(@[A-Za-z0-9._-]{2,40})").find(uri?.rawPath ?: "")?.groupValues?.getOrNull(1)
                        if (handle != null) "YouTube $handle" else "YouTube"
                    } else {
                        uri?.host?.removePrefix("www.")?.takeIf { it.isNotBlank() }?.take(60) ?: preset.defaultSpaceName
                    }
                }
            }
            else -> preset.defaultSpaceName
        }
    }

    private val BOARD_NAME_RE = Regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$")
    private val PTT_BOARD_PATH_RE = Regex(
        "^/bbs/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})(?:/(?:(?:index\\d*|[MG]\\.\\d{9,12}\\.A\\.[A-Za-z0-9]{1,8})\\.html)?)?$",
        RegexOption.IGNORE_CASE,
    )
    private val PTT_ATOM_PATH_RE = Regex("^/atom/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})\\.xml$", RegexOption.IGNORE_CASE)
    private val PTT_ARTICLE_URL_RE = Regex("^https?://(?:www\\.)?ptt\\.cc/bbs/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})/([MG]\\.\\d{9,12}\\.A\\.[A-Za-z0-9]{1,8})\\.html$", RegexOption.IGNORE_CASE)
    private val SERIES_PREFIX_RE = Regex("^(?:Re:\\s*|Fw:\\s*|\\[Fw\\]\\s*)", RegexOption.IGNORE_CASE)
    private val TITLE_TAG_RE = Regex("^\\[([^\\[\\]]{1,16})\\]")
    private val URL_SCAN_RE = Regex("https?://[^\\s<>\"'\\]）」。，、]+", RegexOption.IGNORE_CASE)
    private val IMAGE_URL_RE = Regex("^https://[^\\s<>\"']+\\.(?:jpe?g|png|webp|gif|avif)(?:[?#][^\\s<>\"']*)?$", RegexOption.IGNORE_CASE)
    private val IMGUR_PAGE_RE = Regex("^https?://(?:m\\.)?imgur\\.com/([A-Za-z0-9]{5,12})(?:[?#].*)?$", RegexOption.IGNORE_CASE)
    private val MEEE_PAGE_RE = Regex("^https?://(?:www\\.)?meee\\.com\\.tw/([A-Za-z0-9]{6,14})(?:[?#].*)?$", RegexOption.IGNORE_CASE)
    private val YT_ID_RE = Regex("^[A-Za-z0-9_-]{11}$")

    fun normalizeBoardName(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        if (BOARD_NAME_RE.matches(trimmed)) return trimmed
        if (trimmed.startsWith("/bbs/", ignoreCase = true) || trimmed.startsWith("bbs/", ignoreCase = true)) {
            val path = if (trimmed.startsWith("/")) trimmed else "/$trimmed"
            val m = PTT_BOARD_PATH_RE.matchEntire(path.substringBefore('#').substringBefore('?'))
            return m?.groupValues?.getOrNull(1)?.takeIf { BOARD_NAME_RE.matches(it) }
        }
        val withScheme = if (trimmed.startsWith("http://", true) || trimmed.startsWith("https://", true)) trimmed else "https://$trimmed"
        val uri = runCatching { URI(withScheme) }.getOrNull() ?: return null
        val host = uri.host?.lowercase() ?: return null
        if (host != "www.ptt.cc" && host != "ptt.cc") return null
        val path = (uri.rawPath ?: "").trimEnd('/')
        val bbsMatch = PTT_BOARD_PATH_RE.matchEntire(path)
        if (bbsMatch != null) return bbsMatch.groupValues[1].takeIf { BOARD_NAME_RE.matches(it) }
        val atomMatch = PTT_ATOM_PATH_RE.matchEntire(path)
        if (atomMatch != null) return atomMatch.groupValues[1].takeIf { BOARD_NAME_RE.matches(it) }
        return null
    }

    fun isValidArticleUrl(url: String?): Boolean {
        val u = url?.trim() ?: return false
        return PTT_ARTICLE_URL_RE.matches(u)
    }

    fun safeHttpUrl(raw: String?): String? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host?.takeIf { it.isNotBlank() } ?: return null
        if (uri.userInfo != null) return null
        return if (host.isNotEmpty()) trimmed else null
    }

    fun extractAuthorId(raw: String?): String {
        val clean = raw?.trim() ?: return ""
        return clean.substringBefore(' ').substringBefore('(').trim()
    }

    fun extractTitleTag(title: String?): String? {
        var rest = title?.trim() ?: return null
        repeat(6) {
            val m = SERIES_PREFIX_RE.find(rest) ?: return@repeat
            rest = rest.substring(m.range.last + 1).trimStart()
        }
        val tag = TITLE_TAG_RE.find(rest)?.groupValues?.getOrNull(1)?.trim()
        return tag?.takeIf { it.isNotEmpty() }
    }

    fun normalizeSeriesKey(board: String?, title: String?): String? {
        val cleanBoard = board?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
        var rest = title?.replace(Regex("\\s+"), " ")?.trim() ?: return null
        repeat(8) {
            val m = SERIES_PREFIX_RE.find(rest) ?: return@repeat
            rest = rest.substring(m.range.last + 1).trimStart()
        }
        val base = rest.trim()
        if (base.length < 2) return null
        return "$cleanBoard::${base.lowercase()}"
    }

    fun normalizeImageUrl(raw: String?): String? {
        val trimmed = raw?.trim()?.trimEnd('.', ',', ';', ':', '!', '?', ')', '】', '」') ?: return null
        if (ShortMediaLink.isDestructiveUrl(trimmed) || ShortMediaLink.isHostedUrl(trimmed)) return null
        val imgur = IMGUR_PAGE_RE.matchEntire(trimmed)
        val meee = if (imgur == null) MEEE_PAGE_RE.matchEntire(trimmed) else null
        val candidate = when {
            imgur != null -> "https://i.imgur.com/${imgur.groupValues[1]}.jpg"
            meee != null -> "https://i.meee.com.tw/${meee.groupValues[1]}.jpg"
            IMAGE_URL_RE.matches(trimmed) -> trimmed
            else -> return null
        }
        val safe = safeHttpUrl(candidate) ?: return null
        if (!safe.startsWith("https://", ignoreCase = true)) return null
        val host = runCatching { URI(safe).host }.getOrNull() ?: return null
        if (!DcardParser.isPublicHostname(host)) return null
        return safe
    }

    fun extractYouTubeId(raw: String?): String? {
        val safe = safeHttpUrl(raw) ?: return null
        val uri = runCatching { URI(safe) }.getOrNull() ?: return null
        val host = uri.host?.lowercase() ?: return null
        val path = uri.rawPath ?: ""
        val id = when (host) {
            "youtu.be" -> path.trimStart('/').substringBefore('/')
            "www.youtube.com", "youtube.com", "m.youtube.com" -> when {
                path == "/watch" -> uri.rawQuery.orEmpty().split('&')
                    .firstOrNull { it.startsWith("v=") }?.removePrefix("v=")?.substringBefore('#').orEmpty()
                path.startsWith("/shorts/") || path.startsWith("/live/") -> path.split('/').getOrNull(2).orEmpty()
                else -> ""
            }
            else -> ""
        }
        return id.takeIf { YT_ID_RE.matches(it) }
    }

    fun extractCommentMedia(text: String): PttCommentMedia {
        val images = mutableListOf<String>()
        val youtube = mutableListOf<String>()
        val seenImg = mutableSetOf<String>()
        val seenYt = mutableSetOf<String>()
        for (m in URL_SCAN_RE.findAll(text)) {
            val raw = m.value.trimEnd('.', ',', ';', ':', '!', '?', ')', '】', '」')
            if (images.size < 3) {
                val img = normalizeImageUrl(raw)
                if (img != null && seenImg.add(img)) {
                    images.add(img)
                    continue
                }
            }
            if (youtube.size < 2) {
                val yt = extractYouTubeId(raw)
                if (yt != null && seenYt.add(yt)) {
                    youtube.add("https://www.youtube.com/watch?v=$yt")
                }
            }
        }
        return PttCommentMedia(images, youtube)
    }

    fun formatPushLabel(score: Int): String = when {
        score >= 100 -> "爆"
        score <= -100 -> "XX"
        score <= -10 -> "X${minOf(9, (-score) / 10)}"
        score > 0 -> score.toString()
        else -> ""
    }

    fun pushTone(label: String?, score: Int?): PttPushTone {
        val clean = label?.trim().orEmpty()
        if (clean == "爆" || (score != null && score >= 100)) return PttPushTone.BOOM
        if (clean.startsWith("X", ignoreCase = true) || (score != null && score <= -10)) return PttPushTone.BOO
        val num = clean.toIntOrNull()
        if ((score != null && score >= 30) || (num != null && num >= 30)) return PttPushTone.HOT
        if ((score != null && score > 0) || (num != null && num > 0)) return PttPushTone.WARM
        return PttPushTone.NEUTRAL
    }

    fun platformLabel(platform: String): String = when (platform.lowercase()) {
        "instagram" -> "Instagram"
        "threads" -> "Threads"
        "x" -> "X"
        "facebook" -> "Facebook"
        "youtube" -> "YouTube"
        "reddit" -> "Reddit"
        "bluesky" -> "Bluesky"
        "mastodon" -> "Mastodon"
        "ptt" -> "PTT"
        "dcard" -> "Dcard"
        "rss" -> "RSS"
        else -> "Web"
    }

    fun friendlyError(err: Throwable, fallback: String): String = when (err) {
        is ApiError.Offline -> "The server could not be reached."
        is ApiError.SignedOut -> "Your session expired — sign in again."
        is ApiError.Status -> err.error?.takeIf { it.isNotBlank() } ?: fallback
        else -> err.message?.takeIf { it.isNotBlank() } ?: fallback
    }
}

@Serializable
data class SpaceFeedItem(
    val id: String,
    val vaultId: String,
    val kind: String = "rss",
    val platform: String = "web",
    val url: String? = null,
    val title: String = "",
    val intervalMinutes: Int = 30,
    val nextPollAt: Long = 0L,
    val lastPolledAt: Long? = null,
    val lastError: String? = null,
    val lastItemCount: Int = 0,
    val paused: Boolean = false,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class SpaceFeedListResponse(val feeds: List<SpaceFeedItem> = emptyList())

@Serializable
data class CreateSpaceFeedResponse(
    val feed: SpaceFeedItem,
    val imported: Int? = null,
    val skipped: Int? = null,
    val token: String? = null,
    val pushUrl: String? = null,
)

@Serializable
data class SyncSpaceFeedResponse(
    val feed: SpaceFeedItem,
    val imported: Int = 0,
    val skipped: Int = 0,
)

@Serializable
data class UpdateSpaceFeedResponse(
    val feed: SpaceFeedItem,
    val token: String? = null,
    val pushUrl: String? = null,
)

@Serializable
data class ClearSpaceFeedsResponse(
    val cleared: Int = 0,
    val keptPinned: Int = 0,
    val keptSaved: Int = 0,
    val hasMore: Boolean = false,
)

@Serializable
data class PttComment(
    val tag: String,
    val userId: String,
    val content: String,
    val time: String = "",
)

@Serializable
data class PttCommentsResponse(
    val board: String,
    val articleId: String,
    val url: String,
    val author: String = "",
    val authorId: String = "",
    val title: String = "",
    val publishedAt: Long = 0L,
    val pushCount: Int = 0,
    val booCount: Int = 0,
    val arrowCount: Int = 0,
    val netScore: Int = 0,
    val pushLabel: String = "",
    val comments: List<PttComment> = emptyList(),
    val fetchedAt: Long = 0L,
    val cached: Boolean = false,
    val source: String? = null,
)

@Serializable
data class FeedAiUsage(
    val used: Int = 0,
    val limit: Int = 100,
    val remaining: Int = 100,
    val resetsAt: String = "",
)

@Serializable
data class PttCommentsSummaryResponse(
    val summary: String,
    val highlights: List<String> = emptyList(),
    val contrarian: String = "",
    val commentCount: Int = 0,
    val cached: Boolean = false,
    val usage: FeedAiUsage = FeedAiUsage(),
)
