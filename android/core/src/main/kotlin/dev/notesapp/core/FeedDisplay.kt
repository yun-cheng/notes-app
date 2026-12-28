package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import java.net.URI
import java.net.URLDecoder
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Unified Threads-style feed header (`primary › destination › category`). */
data class FeedHeaderDisplay(
    val primary: String,
    val primaryTitle: String? = null,
    val destination: String? = null,
    val primaryIsSource: Boolean = false,
    val category: String? = null,
    val sourceLabel: String = "",
)

data class YouTubeEmbedInfo(
    val videoId: String,
    val startSeconds: Int? = null,
    val watchUrl: String,
    val thumbnailUrl: String,
)

data class RelativeFeedTime(val label: String, val full: String)

data class MergedPttComment(
    val floor: Int,
    val endFloor: Int,
    val tag: String,
    val userId: String,
    val content: String,
    val time: String,
    val lineCount: Int,
)

data class PttBoardUrlFilters(
    val board: String?,
    val minPush: Int = 0,
    val skipAnnouncements: Boolean = true,
    val titleTags: List<String> = emptyList(),
    val keywords: List<String> = emptyList(),
    val authors: List<String> = emptyList(),
)

data class OpmlFeedEntry(
    val url: String,
    val title: String,
    val folder: String? = null,
    val platform: String = "rss",
)

/**
 * Unified Feed display helpers, PTT comment merging, image deduplication/fallback, YouTube embed parsing,
 * soft-mute checks, and client-side OPML 2.0 import/export, matching Web's `feedDisplay.ts` & `opml.ts`.
 */
object FeedDisplay {
    private val GENERIC_ANON_AUTHORS = setOf("匿名", "匿名用戶", "anonymous", "dcard", "dcard卡友", "卡友")
    private val OBJECT_TOSTRING_RE = Regex("^\\[object\\s+\\w+\\]$", RegexOption.IGNORE_CASE)
    private val DCARD_IMPRESSION_AUTHOR_RE = Regex(
        "^\\d+(?:[.,]\\d+)?\\s*[kKmM萬億]?\\+?\\s*(?:次(?:曝光|瀏覽|觀看|閱讀|點擊|查看)|人(?:看過|瀏覽|觀看)|views?|impressions?)$",
        RegexOption.IGNORE_CASE,
    )
    private val PTT_FILTER_SUFFIX_RE = Regex("\\s*\\((?:爆|≥\\d+推)\\)\\s*$")
    private val PTT_TITLE_CATEGORY_RE = Regex("^((?:(?:Re|Fw)\\s*:\\s*)*)(?:\\[([^\\]\\r\\n]{1,12})\\]|［([^］\\r\\n]{1,12})］)\\s*(.*)$", RegexOption.IGNORE_CASE)
    private val PURE_NUMERIC_TAG_RE = Regex("^[\\d,/\\-.:]+(?:st|nd|rd|th)?$", RegexOption.IGNORE_CASE)
    private val MULTI_SOURCE_SPACE_RE = Regex("[&+/|,、]")
    private val EXTRA_IMAGE_HOST_RE = Regex("^https?://(?:(?:megapx-assets|megapx|imgur|sticker-assets)\\.dcard\\.tw|pbs\\.twimg\\.com/media)/", RegexOption.IGNORE_CASE)
    private val DCARD_MEGAPX_BARE_RE = Regex("^https?://(?:megapx-assets|megapx)\\.dcard\\.tw/(?:v1/)?images/([a-z0-9_-]{8,80})/?$", RegexOption.IGNORE_CASE)
    private val DCARD_MEGAPX_VARIANT_RE = Regex("^https?://(?:megapx-assets|megapx)\\.dcard\\.tw/(?:v1/)?images/([a-z0-9_-]{8,80})/([^/?#]+)$", RegexOption.IGNORE_CASE)
    private val IMGUR_ID_RE = Regex("^https?://(?:i\\.|m\\.)?imgur\\.com/([A-Za-z0-9]{5,12})(?:\\.[a-z]+)?(?:[?#].*)?$", RegexOption.IGNORE_CASE)
    private val MEEE_ID_RE = Regex("^https?://(?:i\\.|www\\.)?meee\\.com\\.tw/([A-Za-z0-9]{6,14})(?:\\.[a-z]+)?(?:[?#].*)?$", RegexOption.IGNORE_CASE)
    private val YTIMG_ID_RE = Regex("^https?://i\\d?\\.ytimg\\.com/vi/([A-Za-z0-9_-]{11})/", RegexOption.IGNORE_CASE)
    private val IMAGE_EXT_HTTP_RE = Regex("^https?://[^\\s<>\"']+\\.(?:jpe?g|png|webp|gif|avif)(?:[?#][^\\s<>\"']*)?$", RegexOption.IGNORE_CASE)
    private val BARE_URL_RE = Regex("https?://[^\\s<>\"'\\]）」。，、]+", RegexOption.IGNORE_CASE)
    private val YT_ID_RE = Regex("^[A-Za-z0-9_-]{11}$")
    private val YT_TIME_RE = Regex("^(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s?)?$", RegexOption.IGNORE_CASE)
    private val PTT_TIME_RE = Regex("^(?:(\\d{4})/)?(\\d{1,2})/(\\d{1,2})\\s+(\\d{1,2}):(\\d{2})(?::(\\d{2}))?$")
    private val PTT_SENTENCE_END_RE = Regex("[。！？!?…」】》)~～]$")
    private val PTT_LIST_NEXT_RE = Regex("^(?:\\d+[.、)]|[-•*#>@]|Re:)", RegexOption.IGNORE_CASE)
    private val PTT_ENDS_URL_RE = Regex("https?://\\S+$", RegexOption.IGNORE_CASE)
    private val PTT_STARTS_URL_RE = Regex("^https?://", RegexOption.IGNORE_CASE)
    private val PTT_ASCII_END_RE = Regex("[A-Za-z0-9,.;:]$")
    private val PTT_ASCII_START_RE = Regex("^[A-Za-z0-9]")

    private const val PTT_TZ_OFFSET_MS = 8L * 3_600_000L
    private const val PTT_MERGE_MAX_LINES = 12
    private const val PTT_MERGE_STEP_MS = 60_000L
    private const val PTT_MERGE_SPAN_MS = 120_000L

    fun isGenericAnonymousAuthor(raw: String?): Boolean {
        if (raw.isNullOrBlank()) return true
        val trimmed = raw.trim()
        if (OBJECT_TOSTRING_RE.matches(trimmed) || DCARD_IMPRESSION_AUTHOR_RE.matches(trimmed)) return true
        val norm = trimmed.trimStart('@').replace(Regex("\\s+"), "").lowercase()
        return norm.isEmpty() || norm in GENERIC_ANON_AUTHORS
    }

    /** Extracts PTT `[Category]` tag from title; keeps Dcard & other titles verbatim. */
    fun parseFeedTitle(feed: CardFeedSource?, rawTitle: String?): Pair<String?, String> {
        val original = rawTitle?.trim().orEmpty()
        if (original.isEmpty() || feed == null) return null to original
        if (feed.platform.equals("ptt", ignoreCase = true)) {
            val m = PTT_TITLE_CATEGORY_RE.matchEntire(original) ?: return null to original
            val rawPrefix = m.groupValues[1].trim()
            val category = m.groupValues[2].ifEmpty { m.groupValues[3] }.trim()
            val rest = m.groupValues[4].trim()
            if (category.isEmpty() || rest.isEmpty() || PURE_NUMERIC_TAG_RE.matches(category)) {
                return null to original
            }
            val prefix = rawPrefix.replace(Regex("\\s*:\\s*"), ": ").replace(Regex("\\s+"), " ").trim()
            return category to (if (prefix.isNotEmpty()) "$prefix $rest" else rest)
        }
        return null to original
    }

    private fun normalizeMatchKey(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        return raw
            .replace(PTT_FILTER_SUFFIX_RE, "")
            .replace(Regex("^r/", RegexOption.IGNORE_CASE), "")
            .lowercase()
            .replace(Regex("[\\s_-]+"), " ")
            .trim()
    }

    fun formatFeedAuthor(feed: CardFeedSource): Pair<String, String?> {
        val raw = feed.author?.replace(Regex("\\s+"), " ")?.trim().orEmpty()
        if (raw.isEmpty()) return "" to null
        if (OBJECT_TOSTRING_RE.matches(raw) || DCARD_IMPRESSION_AUTHOR_RE.matches(raw)) {
            return (if (feed.platform.equals("dcard", ignoreCase = true)) "匿名" else "") to null
        }
        if (feed.platform.equals("ptt", ignoreCase = true)) {
            val id = PttFeeds.extractAuthorId(raw)
            if (id.isNotEmpty() && id != raw) return id to raw
        }
        return raw to null
    }

    fun formatFeedSourceLabel(feed: CardFeedSource): String {
        val plat = feed.platform.lowercase()
        if (plat == "ptt") {
            feed.pttBoard?.trim()?.takeIf { it.isNotEmpty() }?.let { return "PTT $it" }
            val cleaned = feed.source?.replace(PTT_FILTER_SUFFIX_RE, "")?.trim().orEmpty()
            return cleaned.ifEmpty { "PTT" }
        }
        if (plat == "dcard") {
            val forum = feed.dcardForum?.trim()?.takeIf { it.isNotEmpty() } ?: DcardParser.parsePostUrl(feed.url)?.forum
            val forumLabel = DcardParser.forumDisplayName(forum, feed.dcardForumName)
            if (forumLabel != null) return "Dcard $forumLabel"
            val raw = feed.source?.replace(Regex("\\s+"), " ")?.trim().orEmpty()
            if (raw.isNotEmpty() && !Regex("(?:push|browser) bridge$", RegexOption.IGNORE_CASE).containsMatchIn(raw)) return raw
            return "Dcard"
        }
        val rawSource = feed.source?.replace(Regex("\\s+"), " ")?.trim().orEmpty()
        if (plat == "reddit") {
            if (rawSource.isNotEmpty()) return rawSource
            feed.url?.let { u ->
                Regex("/r/([A-Za-z0-9_]+)", RegexOption.IGNORE_CASE).find(u)?.let { return "r/${it.groupValues[1]}" }
            }
            return "Reddit"
        }
        if (plat in setOf("instagram", "threads", "x", "facebook")) {
            return PttFeeds.platformLabel(plat)
        }
        if (rawSource.isNotEmpty()) return rawSource
        if (plat == "rss" || plat == "web") {
            feed.url?.let { u ->
                runCatching { URI(u).host?.removePrefix("www.") }.getOrNull()?.takeIf { it.isNotBlank() }?.let { return it }
            }
        }
        return PttFeeds.platformLabel(plat)
    }

    fun isFeedSourceRedundant(feed: CardFeedSource, currentSpaceName: String?): Boolean {
        val spaceKey = normalizeMatchKey(currentSpaceName)
        if (spaceKey.isEmpty()) return false
        val sourceLabel = formatFeedSourceLabel(feed)
        val sourceKey = normalizeMatchKey(sourceLabel)
        val isComposite = MULTI_SOURCE_SPACE_RE.containsMatchIn(currentSpaceName.orEmpty())
        if (sourceKey.isNotEmpty() && (spaceKey == sourceKey || (!isComposite && spaceKey.startsWith("$sourceKey ")))) return true
        if (feed.platform.equals("ptt", ignoreCase = true) && !feed.pttBoard.isNullOrBlank()) {
            val boardKey = normalizeMatchKey(feed.pttBoard)
            if (boardKey.isNotEmpty() && (spaceKey == boardKey || spaceKey == "ptt $boardKey" || (!isComposite && spaceKey.endsWith(" $boardKey")))) {
                return true
            }
        }
        if (feed.platform.equals("dcard", ignoreCase = true)) {
            val forumAlias = feed.dcardForum?.trim()?.takeIf { it.isNotEmpty() } ?: DcardParser.parsePostUrl(feed.url)?.forum
            val forumLabel = DcardParser.forumDisplayName(forumAlias, feed.dcardForumName)
            for (cand in listOfNotNull(forumAlias, forumLabel)) {
                val k = normalizeMatchKey(cand)
                if (k.isNotEmpty() && (spaceKey == k || spaceKey == "dcard $k" || (!isComposite && spaceKey.endsWith(" $k")))) {
                    return true
                }
            }
        }
        val platKey = normalizeMatchKey(PttFeeds.platformLabel(feed.platform))
        return platKey.isNotEmpty() && spaceKey == platKey && sourceKey == platKey
    }

    private fun trimSpacePrefix(sourceLabel: String, currentSpaceName: String?): String {
        val spaceKey = normalizeMatchKey(currentSpaceName)
        if (spaceKey.isEmpty()) return sourceLabel
        val trimmed = sourceLabel.trim()
        val spaceWords = spaceKey.split(' ').filter { it.isNotEmpty() }
        val lead = spaceWords.firstOrNull() ?: return trimmed
        val isComposite = MULTI_SOURCE_SPACE_RE.containsMatchIn(currentSpaceName.orEmpty())
        if (spaceWords.size == 1 || (!isComposite && (lead == "ptt" || lead == "dcard"))) {
            val re = Regex("^${Regex.escape(lead)}\\s+(.+)$", RegexOption.IGNORE_CASE)
            re.matchEntire(trimmed)?.groupValues?.getOrNull(1)?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        }
        return trimmed
    }

    /** Formats the Threads-style feed header (`primary › destination › category`). */
    fun formatFeedHeader(
        feed: CardFeedSource,
        currentSpaceName: String? = null,
        alwaysShowSource: Boolean = false,
        title: String? = null,
    ): FeedHeaderDisplay {
        val (authorLabel, authorFull) = formatFeedAuthor(feed)
        val sourceLabel = formatFeedSourceLabel(feed)
        val redundant = !alwaysShowSource && isFeedSourceRedundant(feed, currentSpaceName)
        val displayDest = if (alwaysShowSource) sourceLabel else trimSpacePrefix(sourceLabel, currentSpaceName)
        val parsedCategory = parseFeedTitle(feed, title).first

        fun dedupCategory(primary: String, dest: String?): String? {
            if (parsedCategory.isNullOrBlank()) return null
            val ck = normalizeMatchKey(parsedCategory)
            if (ck.isEmpty()) return null
            if (ck == normalizeMatchKey(primary) || (dest != null && ck == normalizeMatchKey(dest))) return null
            return parsedCategory
        }

        if (authorLabel.isNotEmpty()) {
            val authorSameAsSource = normalizeMatchKey(authorLabel) == normalizeMatchKey(sourceLabel)
            val destination = if (redundant || authorSameAsSource) null else displayDest
            return FeedHeaderDisplay(
                primary = authorLabel,
                primaryTitle = authorFull,
                destination = destination,
                primaryIsSource = false,
                category = dedupCategory(authorLabel, destination),
                sourceLabel = sourceLabel,
            )
        }
        return FeedHeaderDisplay(
            primary = displayDest,
            destination = null,
            primaryIsSource = !redundant,
            category = dedupCategory(displayDest, null),
            sourceLabel = sourceLabel,
        )
    }

    /** Code-point safe single-character avatar initial (never splits emoji surrogate pairs). */
    fun feedAvatarInitial(name: String?): String {
        val cleaned = name.orEmpty().trimStart('@').trim()
        if (cleaned.isEmpty()) return "?"
        val cp = cleaned.codePointAt(0)
        val first = String(Character.toChars(cp))
        return first.uppercase(Locale.ROOT)
    }

    private val DCARD_STICKER_PATH_RE = Regex("/stickers?/", RegexOption.IGNORE_CASE)

    /** True when [raw] points to a Dcard sticker image (`sticker-assets.dcard.tw` or `*.dcard.tw/stickers/`). */
    fun isDcardStickerUrl(raw: String?): Boolean {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        val host = uri.host?.lowercase()?.trimEnd('.') ?: return false
        if (host == "sticker-assets.dcard.tw") return true
        return (host == "dcard.tw" || host.endsWith(".dcard.tw")) &&
            DCARD_STICKER_PATH_RE.containsMatchIn(uri.rawPath.orEmpty())
    }

    /** Deduplication key for feed images across inline body & bottom media strip. */
    fun feedImageDedupeKey(raw: String?): String? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        DCARD_MEGAPX_BARE_RE.matchEntire(trimmed)?.let { return "dcard-megapx:${it.groupValues[1].lowercase()}" }
        DCARD_MEGAPX_VARIANT_RE.matchEntire(trimmed)?.let { return "dcard-megapx:${it.groupValues[1].lowercase()}" }
        IMGUR_ID_RE.matchEntire(trimmed)?.let { return "imgur:${it.groupValues[1]}" }
        MEEE_ID_RE.matchEntire(trimmed)?.let { return "meee:${it.groupValues[1]}" }
        YTIMG_ID_RE.find(trimmed)?.let { return "ytimg:${it.groupValues[1]}" }
        return trimmed.substringBefore('#').lowercase()
    }

    private fun rankDcardMegapxVariant(url: String): Int = when {
        Regex("/orig\\.[a-z]+(?:[?#]|$)", RegexOption.IGNORE_CASE).containsMatchIn(url) -> 4
        Regex("/full\\.[a-z]+(?:[?#]|$)", RegexOption.IGNORE_CASE).containsMatchIn(url) -> 3
        Regex("/1280\\.[a-z]+(?:[?#]|$)", RegexOption.IGNORE_CASE).containsMatchIn(url) -> 2
        Regex("/(?:640|320|160)\\.[a-z]+(?:[?#]|$)", RegexOption.IGNORE_CASE).containsMatchIn(url) -> 1
        DCARD_MEGAPX_BARE_RE.matches(url) -> 0
        else -> 2
    }

    fun normalizeDcardMegapxImageUrl(raw: String, feedImageSet: Set<String> = emptySet()): String? {
        val safe = PttFeeds.safeHttpUrl(raw) ?: return null
        val bare = DCARD_MEGAPX_BARE_RE.matchEntire(safe) ?: return null
        val uuid = bare.groupValues[1]
        val targetKey = "dcard-megapx:${uuid.lowercase()}"
        var best: String? = null
        var bestRank = 0
        for (cand in feedImageSet) {
            if (feedImageDedupeKey(cand) != targetKey) continue
            if (DCARD_MEGAPX_BARE_RE.matches(cand)) continue
            val r = rankDcardMegapxVariant(cand)
            if (r > bestRank) {
                bestRank = r
                best = cand
            }
        }
        return best ?: "https://megapx-assets.dcard.tw/images/$uuid/full.jpeg"
    }

    fun dcardMegapxFallbackUrls(raw: String?): List<String> {
        if (raw.isNullOrBlank()) return emptyList()
        val uuid = DCARD_MEGAPX_BARE_RE.matchEntire(raw)?.groupValues?.getOrNull(1)
            ?: DCARD_MEGAPX_VARIANT_RE.matchEntire(raw)?.groupValues?.getOrNull(1)
            ?: return emptyList()
        val candidates = listOf(
            "https://megapx-assets.dcard.tw/images/$uuid/full.jpeg",
            "https://megapx-assets.dcard.tw/images/$uuid/orig.jpeg",
            "https://megapx-assets.dcard.tw/images/$uuid/1280.webp",
            "https://megapx-assets.dcard.tw/images/$uuid/640.jpeg",
        )
        return candidates.filter { !it.equals(raw, ignoreCase = true) }
    }

    /** Resolves a link or bare URL into a public HTTP(S) image URL if it points to an image, Imgur/meee page, Dcard megapx asset, or known feed image. */
    fun resolveInlineImageUrl(raw: String, feedImageSet: Set<String> = emptySet()): String? {
        val trimmed = raw.trim().trimEnd('.', ',', ';', ':', '!', '?', ')', '】', '」', '）', '。', '，', '、')
        if (
            trimmed.isEmpty() ||
            ShortMediaLink.isDestructiveUrl(trimmed) ||
            ShortMediaLink.isShortMediaUrl(trimmed) ||
            ShortMediaLink.isHostedUrl(trimmed)
        ) return null
        normalizeDcardMegapxImageUrl(trimmed, feedImageSet)?.let { return it }
        PttFeeds.normalizeImageUrl(trimmed)?.let { return it }
        val safe = PttFeeds.safeHttpUrl(trimmed) ?: return null
        val host = runCatching { URI(safe).host }.getOrNull() ?: return null
        if (!DcardParser.isPublicHostname(host)) return null
        if (IMAGE_EXT_HTTP_RE.matches(safe) || safe in feedImageSet || EXTRA_IMAGE_HOST_RE.containsMatchIn(safe)) {
            return safe
        }
        return null
    }

    /** Parses YouTube URLs (`/watch?v=`, `youtu.be/`, `/shorts/`, `/embed/`, `/live/`, `/v/`) + optional `t`/`start` timestamp. */
    fun parseYouTubeEmbed(raw: String?): YouTubeEmbedInfo? {
        val safe = PttFeeds.safeHttpUrl(raw) ?: return null
        val uri = runCatching { URI(safe) }.getOrNull() ?: return null
        val host = uri.host?.lowercase() ?: return null
        val path = uri.rawPath ?: ""
        val params = uri.rawQuery.orEmpty().split('&').mapNotNull { kv ->
            val idx = kv.indexOf('=')
            if (idx <= 0) null else kv.substring(0, idx) to kv.substring(idx + 1)
        }.toMap()
        val videoId = when (host) {
            "youtu.be" -> path.trimStart('/').substringBefore('/')
            "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "www.youtube-nocookie.com" -> when {
                path == "/watch" -> params["v"].orEmpty()
                path.startsWith("/shorts/") || path.startsWith("/embed/") || path.startsWith("/live/") || path.startsWith("/v/") ->
                    path.split('/').getOrNull(2).orEmpty()
                else -> ""
            }
            else -> ""
        }
        if (!YT_ID_RE.matches(videoId)) return null
        val startSec = parseYouTubeStart(params["t"] ?: params["start"])
        val watchUrl = buildString {
            append("https://www.youtube.com/watch?v=").append(videoId)
            if (startSec != null && startSec > 0) append("&t=").append(startSec).append("s")
        }
        return YouTubeEmbedInfo(
            videoId = videoId,
            startSeconds = startSec,
            watchUrl = watchUrl,
            thumbnailUrl = "https://i.ytimg.com/vi/$videoId/hqdefault.jpg",
        )
    }

    private fun parseYouTubeStart(raw: String?): Int? {
        val s = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        s.toIntOrNull()?.let { return it.takeIf { n -> n > 0 } }
        val m = YT_TIME_RE.matchEntire(s) ?: return null
        val h = m.groupValues[1].toIntOrNull() ?: 0
        val min = m.groupValues[2].toIntOrNull() ?: 0
        val sec = m.groupValues[3].toIntOrNull() ?: 0
        val total = h * 3600 + min * 60 + sec
        return total.takeIf { it > 0 }
    }

    /** Multi-line preview excerpt from a feed card's TipTap doc with image URLs stripped; preserves original line breaks by default (`reflowPtt = false`). */
    fun feedPreviewExcerpt(
        content: JsonElement?,
        feedImages: List<String> = emptyList(),
        maxChars: Int = 360,
        platform: String? = null,
        reflowPtt: Boolean = false,
    ): String {
        if (content == null) return ""
        val imgSet = feedImages.mapTo(HashSet()) { PttFeeds.normalizeImageUrl(it) ?: it }
        val effective = if (reflowPtt && platform.equals("ptt", ignoreCase = true)) {
            PttReflow.reflowDoc(content) { raw -> resolveInlineImageUrl(raw, imgSet) != null }
        } else content

        val parts = mutableListOf<String>()
        fun walk(n: JsonElement) {
            when (Doc.type(n)) {
                "image", "photo" -> return
                "file" -> {
                    n["attrs"]["transcript"].str?.trim()?.takeIf { it.isNotEmpty() }?.let {
                        parts.add(it)
                        parts.add("\n")
                    }
                    return
                }
                "hardBreak" -> {
                    parts.add("\n")
                    return
                }
                "cardLink" -> {
                    n["attrs"]["label"].str?.takeIf { it.isNotEmpty() }?.let { parts.add(it) }
                    return
                }
                "text" -> {
                    val txt = n["text"].str ?: return
                    val linkHref = n["marks"].arr?.firstOrNull { it["type"].str == "link" }?.get("attrs")?.get("href").str
                    if (linkHref != null) {
                        val imgSrc = resolveInlineImageUrl(linkHref, imgSet)
                        val labelTrim = txt.trim()
                        val isRaw = labelTrim.isEmpty() || labelTrim == linkHref || labelTrim == imgSrc ||
                            resolveInlineImageUrl(labelTrim, imgSet) == imgSrc
                        if (imgSrc != null && isRaw) return
                    }
                    parts.add(txt)
                    return
                }
            }
            n["content"].arr?.forEach(::walk)
            val t = Doc.type(n)
            if (t == "paragraph" || t == "heading" || t == "codeBlock") {
                parts.add("\n")
            } else if ((t == "blockquote" || t == "listItem" || t == "taskItem") && parts.lastOrNull() != "\n") {
                parts.add("\n")
            }
        }
        walk(effective)
        val raw = parts.joinToString("")
            .replace("\r\n", "\n")
            .replace("\r", "\n")
            .replace(BARE_URL_RE) { m -> if (resolveInlineImageUrl(m.value, imgSet) != null) "" else m.value }
        val out = mutableListOf<String>()
        var prevBlank = true
        for (line in raw.split('\n')) {
            val clean = line.replace(Regex("[ \\t]{2,}"), " ").trim()
            if (clean.isEmpty()) {
                if (!prevBlank) {
                    out.add("")
                    prevBlank = true
                }
            } else {
                out.add(clean)
                prevBlank = false
            }
        }
        while (out.isNotEmpty() && out.last().isEmpty()) out.removeAt(out.lastIndex)
        val joined = out.joinToString("\n")
        return if (joined.length <= maxChars) joined else joined.take(maxOf(0, maxChars - 1)).trimEnd() + "…"
    }

    /** Formats an epoch timestamp into Threads-style relative age (`now`, `5m`, `3h`, `2d`, `MMM d`). */
    fun formatRelativeFeedTime(
        epochMs: Long,
        nowMs: Long = System.currentTimeMillis(),
        fallbackLabel: String? = null,
        zone: ZoneId = ZoneId.systemDefault(),
    ): RelativeFeedTime {
        val dt = Instant.ofEpochMilli(epochMs).atZone(zone)
        val nowDt = Instant.ofEpochMilli(nowMs).atZone(zone)
        val fullFmt = DateTimeFormatter.ofPattern("MMM d, yyyy HH:mm", Locale.US)
        val full = fallbackLabel?.takeIf { it.isNotBlank() } ?: dt.format(fullFmt)
        val diff = nowMs - epochMs
        val label = when {
            diff >= -15 * 60_000L && diff < 60_000L -> "now"
            diff in 60_000L until 3_600_000L -> "${diff / 60_000L}m"
            diff in 3_600_000L until 86_400_000L -> "${diff / 3_600_000L}h"
            diff in 86_400_000L until 7 * 86_400_000L -> "${diff / 86_400_000L}d"
            else -> fallbackLabel?.takeIf { it.isNotBlank() }
                ?: dt.format(DateTimeFormatter.ofPattern(if (dt.year == nowDt.year) "MMM d" else "MMM d, yyyy", Locale.US))
        }
        return RelativeFeedTime(label = label, full = full)
    }

    /** Parses PTT comment time (`MM/DD HH:MM` or `YYYY/MM/DD HH:MM[:SS]`) in Taiwan UTC+8. */
    fun parsePttCommentEpoch(
        rawTime: String,
        postCreatedAt: Long? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): Long? {
        val cleaned = rawTime.trim()
        val m = PTT_TIME_RE.matchEntire(cleaned) ?: return null
        val explicitYear = m.groupValues[1].toIntOrNull()
        val month = m.groupValues[2].toIntOrNull()?.takeIf { it in 1..12 } ?: return null
        val day = m.groupValues[3].toIntOrNull()?.takeIf { it in 1..31 } ?: return null
        val hour = m.groupValues[4].toIntOrNull()?.takeIf { it in 0..23 } ?: return null
        val minute = m.groupValues[5].toIntOrNull()?.takeIf { it in 0..59 } ?: return null
        val second = m.groupValues[6].toIntOrNull()?.takeIf { it in 0..59 } ?: 0

        fun epochForYear(year: Int): Long? = runCatching {
            LocalDateTime.of(year, month, day, hour, minute, second).toInstant(ZoneOffset.UTC).toEpochMilli() - PTT_TZ_OFFSET_MS
        }.getOrNull()

        if (explicitYear != null) return epochForYear(explicitYear)
        val nowYear = Instant.ofEpochMilli(nowMs + PTT_TZ_OFFSET_MS).atOffset(ZoneOffset.UTC).year
        val baseYear = postCreatedAt?.takeIf { it > 0L }?.let {
            Instant.ofEpochMilli(it + PTT_TZ_OFFSET_MS).atOffset(ZoneOffset.UTC).year
        } ?: nowYear
        val candidates = listOf(baseYear, baseYear + 1, baseYear - 1, nowYear, nowYear - 1)
            .distinct()
            .mapNotNull(::epochForYear)
        if (candidates.isEmpty()) return null
        val maxOk = nowMs + 15 * 60_000L
        val minOk = (postCreatedAt?.takeIf { it > 0L } ?: 0L) - 36 * 3_600_000L
        val valid = candidates.filter { it <= maxOk && (postCreatedAt == null || postCreatedAt <= 0L || it >= minOk) }
        if (valid.isNotEmpty()) {
            return if (postCreatedAt != null && postCreatedAt > 0L) {
                valid.minByOrNull { kotlin.math.abs(it - postCreatedAt) }
            } else {
                valid.maxOrNull()
            }
        }
        return candidates.minByOrNull { kotlin.math.abs(it - nowMs) }
    }

    fun formatPttCommentTime(
        rawTime: String,
        postCreatedAt: Long? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): RelativeFeedTime {
        val cleaned = rawTime.trim()
        if (cleaned.isEmpty()) return RelativeFeedTime("", "")
        val epoch = parsePttCommentEpoch(cleaned, postCreatedAt, nowMs) ?: return RelativeFeedTime(cleaned, cleaned)
        return formatRelativeFeedTime(epoch, nowMs, fallbackLabel = cleaned)
    }

    private fun pttLineJoinSeparator(prevLine: String, nextLine: String, userId: String): String {
        val prev = prevLine.trimEnd()
        val next = nextLine.trimStart()
        if (prev.isEmpty() || next.isEmpty()) return ""
        if (PTT_ENDS_URL_RE.containsMatchIn(prev) || PTT_STARTS_URL_RE.containsMatchIn(next)) return "\n"
        if (PTT_SENTENCE_END_RE.containsMatchIn(prev) || PTT_LIST_NEXT_RE.containsMatchIn(next)) return "\n"
        val prevCols = PttReflow.displayWidth(prev)
        if (prevCols < 34 && PttReflow.displayWidth(userId) + prevCols < 46) return "\n"
        if (PTT_ASCII_END_RE.containsMatchIn(prev) && PTT_ASCII_START_RE.containsMatchIn(next)) return " "
        return ""
    }

    /**
     * Merges split same-author PTT comments (`→` continuations within 60s step / 120s total span, max 12 lines),
     * matching Web's `mergePttComments`. Preserves `floor..endFloor` ranges for floor-jump search.
     */
    fun mergePttComments(
        comments: List<PttComment>,
        postCreatedAt: Long? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): List<MergedPttComment> {
        if (comments.isEmpty()) return emptyList()
        val out = mutableListOf<MergedPttComment>()
        var prevFirstEpoch: Long? = null
        var prevLastEpoch: Long? = null
        var prevLastLine = ""

        comments.forEachIndexed { idx, c ->
            val floor = idx + 1
            val cleanedTime = c.time.trim()
            val epoch = parsePttCommentEpoch(cleanedTime, postCreatedAt, nowMs)
            val prev = out.lastOrNull()
            val sameAuthor = prev != null &&
                prev.userId.isNotBlank() &&
                prev.userId.trim().equals(c.userId.trim(), ignoreCase = true)
            val canMerge = prev != null &&
                sameAuthor &&
                prev.lineCount < PTT_MERGE_MAX_LINES &&
                c.tag == "→" &&
                run {
                    if (epoch != null && prevLastEpoch != null && prevFirstEpoch != null) {
                        val step = epoch - prevLastEpoch!!
                        val span = epoch - prevFirstEpoch!!
                        step in 0L..PTT_MERGE_STEP_MS && span in 0L..PTT_MERGE_SPAN_MS
                    } else {
                        cleanedTime.isNotEmpty() && cleanedTime == prev.time.trim()
                    }
                }

            if (canMerge) {
                val mergedPrev = prev
                val sep = pttLineJoinSeparator(prevLastLine, c.content, c.userId)
                val joined = mergedPrev.content + sep + c.content.trimStart()
                out[out.lastIndex] = mergedPrev.copy(
                    endFloor = floor,
                    content = joined,
                    time = cleanedTime.ifEmpty { mergedPrev.time },
                    lineCount = mergedPrev.lineCount + 1,
                )
                prevLastEpoch = epoch ?: prevLastEpoch
                prevLastLine = c.content
            } else {
                out.add(
                    MergedPttComment(
                        floor = floor,
                        endFloor = floor,
                        tag = c.tag,
                        userId = c.userId,
                        content = c.content,
                        time = cleanedTime,
                        lineCount = 1,
                    ),
                )
                prevFirstEpoch = epoch
                prevLastEpoch = epoch
                prevLastLine = c.content
            }
        }
        return out
    }

    /** Accurate comment count across PTT, Dcard, and live-refreshed counts. */
    fun effectiveFeedCommentCount(card: Card, liveCount: Int? = null): Int? {
        val feed = card.feed ?: return null
        val candidates = listOfNotNull(
            liveCount?.takeIf { it >= 0 },
            feed.pttCommentCount?.takeIf { it >= 0 },
            feed.dcardCommentCount?.takeIf { it >= 0 },
            feed.dcardComments.size.takeIf { it > 0 },
        )
        return candidates.maxOrNull()
    }

    /** Checks whether a feed card matches the space's soft-mute keywords or muted authors. */
    fun feedMuteReason(card: Card, settings: SpaceFeedSettings?): String? {
        val feed = card.feed ?: return null
        if (settings == null) return null
        val mutedAuthors = settings.mutedAuthors.orEmpty()
        if (mutedAuthors.isNotEmpty()) {
            val rawAuthor = feed.author?.trim().orEmpty()
            if (rawAuthor.isNotEmpty() && !isGenericAnonymousAuthor(rawAuthor)) {
                val candidates = buildSet {
                    add(rawAuthor.lowercase().trimStart('@'))
                    if (feed.platform.equals("ptt", ignoreCase = true)) {
                        PttFeeds.extractAuthorId(rawAuthor).lowercase().takeIf { it.isNotEmpty() }?.let(::add)
                    }
                }
                for (muted in mutedAuthors) {
                    val m = muted.trim().trimStart('@').lowercase()
                    if (m.isNotEmpty() && m in candidates) return "Muted author: $muted"
                }
            }
        }
        val mutedKeywords = settings.mutedKeywords.orEmpty()
        if (mutedKeywords.isNotEmpty()) {
            val haystack = (card.title + "\n" + Doc.plainText(card.content)).lowercase()
            for (kw in mutedKeywords) {
                val k = kw.trim().lowercase()
                if (k.isNotEmpty() && haystack.contains(k)) return "Muted keyword: $kw"
            }
        }
        return null
    }

    /** When a source was last checked, as its row says it. */
    fun syncedAgo(at: Long?, nowMs: Long = System.currentTimeMillis()): String {
        if (at == null || at <= 0L) return "Not synced yet"
        val minutes = (nowMs - at).coerceAtLeast(0L) / 60_000L
        return when {
            minutes < 1 -> "Just now"
            minutes < 60 -> "${minutes}m ago"
            minutes < 24 * 60 -> "${minutes / 60}h ago"
            else -> "${minutes / (24 * 60)}d ago"
        }
    }

    /** A PTT source's filters in one line, "" with none. */
    fun pttFilterSummary(url: String?): String {
        val f = parsePttBoardUrlFilters(url)
        return listOfNotNull(
            if (f.minPush >= 100) "爆" else if (f.minPush > 0) "≥${f.minPush}推" else null,
            f.titleTags.takeIf { it.isNotEmpty() }?.joinToString(" ") { "[$it]" },
            f.keywords.takeIf { it.isNotEmpty() }?.joinToString(", ", prefix = "關鍵字: "),
            f.authors.takeIf { it.isNotEmpty() }?.joinToString(", ", prefix = "作者: "),
            if (f.skipAnnouncements) null else "含公告",
        ).joinToString(" · ")
    }

    /** Parses PTT board filter params encoded in a `SpaceFeedItem.url` fragment (`#minPush=30&skipAnn=0&tags=...&q=...&authors=...`). */
    fun parsePttBoardUrlFilters(url: String?): PttBoardUrlFilters {
        if (url.isNullOrBlank()) return PttBoardUrlFilters(board = null)
        val base = url.substringBefore('#')
        val board = PttFeeds.normalizeBoardName(base)
        val hash = url.substringAfter('#', "")
        if (hash.isEmpty()) return PttBoardUrlFilters(board = board)
        val params = hash.split('&').mapNotNull { pair ->
            val idx = pair.indexOf('=')
            if (idx <= 0) null else {
                val k = pair.substring(0, idx)
                val v = runCatching { URLDecoder.decode(pair.substring(idx + 1), "UTF-8") }.getOrDefault(pair.substring(idx + 1))
                k to v
            }
        }.toMap()
        val minPush = params["minPush"]?.toIntOrNull()?.coerceIn(0, 100) ?: 0
        val skipAnn = params["skipAnn"] != "0"
        val tags = params["tags"]?.split(',')?.map { it.trim() }?.filter { it.isNotEmpty() }?.take(8) ?: emptyList()
        val keywords = params["q"]?.split(',')?.map { it.trim() }?.filter { it.isNotEmpty() }?.take(8) ?: emptyList()
        val authors = params["authors"]?.split(',')?.map { it.trim() }?.filter { it.isNotEmpty() }?.take(12) ?: emptyList()
        return PttBoardUrlFilters(board, minPush, skipAnn, tags, keywords, authors)
    }

    // --- Client-side OPML 2.0 Import / Export (matching src/domain/opml.ts) ---

    private const val MAX_OPML_CHARS = 2_000_000
    private val XML_CTRL_RE = Regex("[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]")
    private val XML_COMMENT_RE = Regex("<!--[\\s\\S]*?-->")
    private val ATTR_RE = Regex("([A-Za-z_][A-Za-z0-9_.:-]*)\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')")

    private fun escapeXml(raw: String): String = raw
        .replace(XML_CTRL_RE, "")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&apos;")

    private fun decodeXmlEntities(raw: String): String = raw
        .replace(Regex("&#x([0-9a-fA-F]+);")) { m ->
            m.groupValues[1].toIntOrNull(16)?.takeIf(Character::isValidCodePoint)?.let { String(Character.toChars(it)) } ?: m.value
        }
        .replace(Regex("&#(\\d+);")) { m ->
            m.groupValues[1].toIntOrNull()?.takeIf(Character::isValidCodePoint)?.let { String(Character.toChars(it)) } ?: m.value
        }
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")

    private fun detectFeedPlatform(url: String, title: String): String {
        val host = runCatching { URI(url).host?.lowercase() }.getOrNull().orEmpty()
        return when {
            host == "ptt.cc" || host == "www.ptt.cc" -> "ptt"
            host.contains("youtube.com") || host == "youtu.be" -> "youtube"
            host.contains("reddit.com") -> "reddit"
            host.contains("bsky.app") -> "bluesky"
            host.contains("mastodon") -> "mastodon"
            title.startsWith("PTT ", ignoreCase = true) -> "ptt"
            else -> "rss"
        }
    }

    /** Quote-aware OPML 1.0/2.0 parser matching Web's `parseOpml` (SSRF-safe public HTTP(S) URLs only). */
    fun parseOpml(xml: String, maxItems: Int = 200): List<OpmlFeedEntry> {
        val bounded = if (xml.length > MAX_OPML_CHARS) xml.substring(0, MAX_OPML_CHARS) else xml
        val cleaned = bounded.replace(XML_COMMENT_RE, "")
        val lower = cleaned.lowercase(Locale.ROOT)
        val len = cleaned.length
        val out = mutableListOf<OpmlFeedEntry>()
        val seen = HashSet<String>()
        val folderStack = ArrayDeque<String>()

        var pos = 0
        while (pos < len) {
            val lt = cleaned.indexOf('<', pos)
            if (lt < 0) break
            var isClosing = false
            var nameStart = lt + 1
            if (nameStart < len && cleaned[nameStart] == '/') {
                isClosing = true
                nameStart++
            }
            if (nameStart + 7 <= len && lower.startsWith("outline", nameStart)) {
                val afterName = nameStart + 7
                val b = cleaned.getOrNull(afterName)
                if (b == '>' || b == '/' || b == ' ' || b == '\t' || b == '\n' || b == '\r') {
                    var i = afterName
                    var quote = '\u0000'
                    while (i < len) {
                        val ch = cleaned[i]
                        if (quote != '\u0000') {
                            if (ch == quote) quote = '\u0000'
                        } else if (ch == '"' || ch == '\'') {
                            quote = ch
                        } else if (ch == '>') {
                            break
                        }
                        i++
                    }
                    if (i >= len) break
                    var endAttr = i
                    var isSelfClosing = false
                    if (!isClosing) {
                        var k = i - 1
                        while (k >= afterName && cleaned[k].isWhitespace()) k--
                        if (k >= afterName && cleaned[k] == '/') {
                            isSelfClosing = true
                            endAttr = k
                        }
                    }
                    if (isClosing) {
                        if (folderStack.isNotEmpty()) folderStack.removeLast()
                    } else {
                        val attrText = cleaned.substring(afterName, endAttr)
                        val attrs = HashMap<String, String>()
                        for (m in ATTR_RE.findAll(attrText)) {
                            attrs[m.groupValues[1].lowercase(Locale.ROOT)] = m.groupValues[2].ifEmpty { m.groupValues[3] }
                        }
                        val xmlUrl = decodeXmlEntities(attrs["xmlurl"].orEmpty()).trim()
                        val label = decodeXmlEntities(attrs["title"] ?: attrs["text"].orEmpty()).trim()
                        val currentFolder = folderStack.lastOrNull().orEmpty()
                        if (xmlUrl.isNotEmpty()) {
                            val validUrl = PttFeeds.safeHttpUrl(xmlUrl)?.takeIf { u ->
                                val uri = runCatching { URI(u) }.getOrNull()
                                val host = uri?.host
                                val port = uri?.port ?: -1
                                host != null && (port == -1 || port == 80 || port == 443) && DcardParser.isPublicHostname(host)
                            }
                            if (validUrl != null && seen.add(validUrl)) {
                                val fallbackHost = runCatching { URI(validUrl).host }.getOrNull().orEmpty()
                                val title = label.ifEmpty { fallbackHost }.take(120)
                                out.add(
                                    OpmlFeedEntry(
                                        url = validUrl,
                                        title = title,
                                        folder = currentFolder.takeIf { it.isNotEmpty() },
                                        platform = detectFeedPlatform(validUrl, title),
                                    ),
                                )
                                if (out.size >= maxItems) break
                            }
                            if (!isSelfClosing) folderStack.addLast(currentFolder)
                        } else if (!isSelfClosing) {
                            folderStack.addLast(if (label.isNotEmpty()) label.take(80) else currentFolder)
                        }
                    }
                    pos = i + 1
                    continue
                }
            }
            pos = lt + 1
        }
        return out
    }

    /** Exports RSS feeds as standard OPML 2.0 XML matching Web's `buildOpml`. */
    fun buildOpml(title: String, feeds: List<SpaceFeedItem>): String {
        val outlines = feeds
            .filter { it.kind == "rss" && !it.url.isNullOrBlank() && (it.url.startsWith("http://", true) || it.url.startsWith("https://", true)) }
            .joinToString("\n") { f ->
                val escTitle = escapeXml(f.title)
                val escUrl = escapeXml(f.url!!)
                "      <outline type=\"rss\" text=\"$escTitle\" title=\"$escTitle\" xmlUrl=\"$escUrl\" />"
            }
        val escSpace = escapeXml(title)
        return buildString {
            appendLine("<?xml version=\"1.0\" encoding=\"UTF-8\"?>")
            appendLine("<opml version=\"2.0\">")
            appendLine("  <head>")
            appendLine("    <title>$escSpace</title>")
            appendLine("  </head>")
            appendLine("  <body>")
            appendLine("    <outline text=\"$escSpace\" title=\"$escSpace\">")
            if (outlines.isNotEmpty()) appendLine(outlines)
            appendLine("    </outline>")
            appendLine("  </body>")
            appendLine("</opml>")
        }
    }

    fun parseFeedTimeRange(raw: String?): FeedTimeRange =
        FeedTimeRange.entries.firstOrNull { it.key == raw } ?: FeedTimeRange.ALL

    fun feedTimeRangeMs(range: FeedTimeRange): Long = range.ms
}

/** Feed Space time-window filter options aligned with Web `FEED_TIME_OPTIONS` (including sub-24h ranges). */
enum class FeedTimeRange(
    val key: String,
    val label: String,
    val shortLabel: String,
    val ms: Long,
) {
    ALL("all", "All time", "Time", 0L),
    H1("1h", "Last 1h", "1h", 3_600_000L),
    H3("3h", "Last 3h", "3h", 3 * 3_600_000L),
    H6("6h", "Last 6h", "6h", 6 * 3_600_000L),
    H12("12h", "Last 12h", "12h", 12 * 3_600_000L),
    H24("24h", "Last 24h", "24h", 86_400_000L),
    D3("3d", "Last 3 days", "3d", 3 * 86_400_000L),
    D7("7d", "Last 7 days", "7d", 7 * 86_400_000L),
}
