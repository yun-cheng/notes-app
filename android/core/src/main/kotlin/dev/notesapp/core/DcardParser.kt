package dev.notesapp.core

import java.net.URI
import kotlin.math.roundToLong

data class DcardPostUrl(val forum: String?, val postId: String)

data class DcardImpressionsDisplay(
    val compact: String,
    val full: String,
    val isViral: Boolean,
)

data class DcardCommentSection(
    val kind: String, // "pinned" | "popular" | "all"
    val title: String,
    val comments: List<DcardComment>,
)

/**
 * Dcard post/comment parsing, formatting, 紫爆 viral impressions, avatar validation, and comment ordering,
 * matching Web's `src/domain/dcardParser.ts` and `DcardComments.tsx`.
 */
object DcardParser {
    const val VIRAL_IMPRESSIONS_THRESHOLD = 1_000_000L

    val FORUM_DISPLAY_NAMES: Map<String, String> = mapOf(
        "trending" to "熱門",
        "mood" to "心情",
        "relationship" to "感情",
        "talk" to "閒聊",
        "funny" to "有趣",
        "girl" to "女孩",
        "makeup" to "美妝",
        "dressup" to "穿搭",
        "food" to "美食",
        "travel" to "旅遊",
        "tech_job" to "科技業",
        "job" to "工作",
        "stock" to "股票",
        "money" to "理財",
        "house" to "購屋",
        "vehicle" to "汽機車",
        "3c" to "3C",
        "acg" to "動漫",
        "apple" to "Apple",
        "game" to "遊戲",
        "entertainer" to "追星",
        "movie" to "電影",
        "music" to "音樂",
        "pet" to "寵物",
        "fitness" to "健身",
        "sport" to "運動",
        "marriage" to "結婚",
        "parentchild" to "親子",
        "graduate" to "研究所",
        "exam" to "考試",
        "studyabroad" to "留學",
        "horoscopes" to "星座",
        "marvel" to "靈異",
        "rainbow" to "彩虹",
        "sex" to "西斯",
        "buyonline" to "網購",
        "saving_money" to "省錢",
        "softwareengineer" to "軟體工程師",
    )

    /** How many Dcard boards one space follows. */
    const val MAX_BOARDS = 8

    /** The boards offered to pick, in order. Any other can be typed. */
    val FORUM_PRESETS: List<String> = listOf(
        "trending", "tech_job", "softwareengineer", "stock", "money", "job", "house", "3c",
        "apple", "relationship", "mood", "talk", "funny", "food", "travel", "acg",
    )

    private val DCARD_POST_URL_RE = Regex(
        "^https?://(?:www\\.|m\\.)?dcard\\.tw/(?:f/([A-Za-z0-9_.-]{1,64})/)?p/(\\d{5,15})(?:[/?#].*)?$",
        RegexOption.IGNORE_CASE,
    )
    private val DCARD_HOSTS = setOf("dcard.tw", "www.dcard.tw", "m.dcard.tw")
    private val DCARD_FORUM_RE = Regex("^[a-z0-9_]{1,40}$", RegexOption.IGNORE_CASE)
    private val DCARD_F_PREFIX_RE = Regex("^/?f/([a-z0-9_]{1,40})(?:/.*)?$", RegexOption.IGNORE_CASE)
    private val DCARD_URL_FORUM_PATH_RE = Regex("^/f/([a-z0-9_]{1,40})(?:/|$)", RegexOption.IGNORE_CASE)
    private val DCARD_RSSHUB_PATH_RE = Regex("/dcard/(?:forum/)?([a-z0-9_]{1,40})(?:/|$)", RegexOption.IGNORE_CASE)
    private val DCARD_TITLE_PREFIX_RE = Regex("^dcard(?:\\s+|$)", RegexOption.IGNORE_CASE)
    private val NON_FORUM_RSSHUB_SEGMENTS = setOf("section", "topics", "popular", "latest", "all", "posts")
    private val NON_FORUM_TITLE_WORDS = setOf("dcard", "rsshub", "rss", "feed", "bridge", "browser", "push", "popular", "latest")
    private val FORUM_BY_LABEL: Map<String, String> = buildMap {
        for ((alias, label) in FORUM_DISPLAY_NAMES) {
            put(label.lowercase(), alias)
        }
    }
    private val IMPRESSION_NUM_RE = Regex("(\\d+(?:[.,]\\d+)?)\\s*([萬億kKmM])?")
    private val IMPRESSION_SUFFIX_RE = Regex("\\s*(?:次(?:曝光|瀏覽|觀看|閱讀)|views?|impressions?)\\s*$", RegexOption.IGNORE_CASE)
    private val IPV4_RE = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")
    private val PERSONA_HANDLE_RE = Regex("^@([A-Za-z0-9_.-]{1,50})$")

    fun parsePostUrl(raw: String?): DcardPostUrl? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val m = DCARD_POST_URL_RE.matchEntire(trimmed) ?: return null
        val forum = m.groupValues[1].takeIf { it.isNotEmpty() }
        val postId = m.groupValues[2]
        return DcardPostUrl(forum = forum, postId = postId)
    }

    fun forumDisplayName(forum: String?, forumName: String?): String? {
        val cleanName = forumName?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanName != null) return cleanName
        val cleanForum = forum?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return FORUM_DISPLAY_NAMES[cleanForum.lowercase()] ?: cleanForum
    }

    /** Normalizes a Dcard forum alias, Chinese label, `/f/<alias>` path, or `dcard.tw/f/<alias>` URL. */
    fun normalizeDcardForumAlias(raw: String?): String? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        FORUM_BY_LABEL[trimmed.lowercase()]?.let { return it }

        if (!trimmed.contains("://") && !trimmed.contains('.')) {
            DCARD_F_PREFIX_RE.matchEntire(trimmed)?.groupValues?.getOrNull(1)?.let { return it.lowercase() }
            val bare = trimmed.trimEnd('/').trim()
            if (DCARD_FORUM_RE.matches(bare)) return bare.lowercase()
        }

        val withScheme = if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
            trimmed
        } else {
            "https://$trimmed"
        }
        val uri = runCatching { URI(withScheme) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if ((scheme != "https" && scheme != "http") || uri.userInfo != null) return null
        val host = uri.host?.lowercase() ?: return null
        if (host !in DCARD_HOSTS) return null
        val path = uri.rawPath ?: ""
        DCARD_URL_FORUM_PATH_RE.find(path)?.groupValues?.getOrNull(1)?.let { return it.lowercase() }
        if (path == "/f" || path == "/f/") return "trending"
        return null
    }

    /** Whether [url] is on dcard.tw itself, which refuses servers: only the browser extension or an RSSHub can read it. */
    fun isDirectDcardHost(url: String): Boolean {
        val clean = url.trim().let { if (it.contains("://")) it else "https://$it" }
        val host = runCatching { URI(clean).host }.getOrNull()?.lowercase()?.trimEnd('.') ?: return false
        return host == "dcard.tw" || host.endsWith(".dcard.tw")
    }

    /** The boards picked and typed, and the first typed one that isn't a board. */
    fun boardChoice(picked: List<String>, typed: String): Pair<List<String>, String?> {
        val parts = typed.split(Regex("[,，\\s]+")).filter { it.isNotEmpty() }
        val boards = (picked + parts).mapNotNull(::normalizeDcardForumAlias).distinct().take(12)
        return boards to parts.firstOrNull { normalizeDcardForumAlias(it) == null }
    }

    /** Extracts a Dcard forum alias from an RSSHub Dcard URL (e.g. `/dcard/forum/tech_job/popular`) or feed title (`Dcard 科技業`). */
    fun parseDcardRssHubForum(url: String?, title: String?): String? {
        if (!url.isNullOrBlank()) {
            runCatching { URI(url.trim()) }.getOrNull()?.rawPath?.let { path ->
                val candidate = DCARD_RSSHUB_PATH_RE.find(path)?.groupValues?.getOrNull(1)?.lowercase()
                if (candidate != null && candidate !in NON_FORUM_RSSHUB_SEGMENTS) {
                    normalizeDcardForumAlias(candidate)?.let { return it }
                }
            }
        }
        if (!title.isNullOrBlank()) {
            val stripped = title.replace(DCARD_TITLE_PREFIX_RE, "").trim()
            if (stripped.isNotEmpty()) {
                val low = stripped.lowercase()
                FORUM_BY_LABEL[low]?.let { return it }
                if (low in FORUM_DISPLAY_NAMES) return low
                if (low !in NON_FORUM_TITLE_WORDS) {
                    val norm = normalizeDcardForumAlias(stripped)
                    if (norm != null && norm !in NON_FORUM_TITLE_WORDS) return norm
                }
            }
        }
        return null
    }

    /** Formats a count matching Web's `formatDcardCountLabel` (`萬`, `k`, or exact integer). */
    fun formatCountLabel(count: Long?): String {
        if (count == null || count <= 0L) return ""
        if (count >= 10_000L) {
            val wan = count / 10_000.0
            val formatted = String.format(java.util.Locale.US, "%.1f", wan).removeSuffix(".0")
            return "${formatted}萬"
        }
        if (count >= 1_000L) {
            val k = count / 1_000.0
            val formatted = String.format(java.util.Locale.US, "%.1f", k).removeSuffix(".0")
            return "${formatted}k"
        }
        return count.toString()
    }

    fun formatCountLabel(count: Int?): String = formatCountLabel(count?.toLong())

    /** Heat tone matching Web's `dcardLikeTone` (`>= 500` boom, `>= 100` hot, `> 0` warm). */
    fun likeTone(count: Int?): PttPushTone = when {
        count == null || count <= 0 -> PttPushTone.NEUTRAL
        count >= 500 -> PttPushTone.BOOM
        count >= 100 -> PttPushTone.HOT
        else -> PttPushTone.WARM
    }

    /** Parses a raw impression string like `"20萬+次曝光"` or `"1.2M views"` into a numeric count. */
    fun parseImpressions(raw: String?): Long? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val compact = trimmed.replace(",", "")
        val m = IMPRESSION_NUM_RE.find(compact) ?: return null
        val num = m.groupValues[1].toDoubleOrNull() ?: return null
        if (!num.isFinite() || num <= 0.0) return null
        val mult = when (m.groupValues[2]) {
            "萬" -> 10_000.0
            "億" -> 100_000_000.0
            "k", "K" -> 1_000.0
            "m", "M" -> 1_000_000.0
            else -> 1.0
        }
        return (num * mult).roundToLong()
    }

    /** Formats Dcard post impressions and flags 紫爆 (`>= 1,000,000`), matching `formatDcardImpressionsDisplay`. */
    fun formatImpressionsDisplay(count: Long?, rawLabel: String?): DcardImpressionsDisplay? {
        val numericCount = count?.takeIf { it > 0L }
        val cleanLabel = rawLabel?.trim()?.takeIf { it.isNotEmpty() }
        val labelCount = parseImpressions(cleanLabel)
        val effectiveCount = when {
            numericCount != null && labelCount != null -> maxOf(numericCount, labelCount)
            else -> numericCount ?: labelCount
        }
        val isViral = (effectiveCount ?: 0L) >= VIRAL_IMPRESSIONS_THRESHOLD

        if (cleanLabel != null && (numericCount == null || (labelCount != null && labelCount >= numericCount))) {
            val compact = cleanLabel.replace(IMPRESSION_SUFFIX_RE, "").trim().ifEmpty { cleanLabel }
            val full = if (cleanLabel.contains("曝光") || cleanLabel.contains("瀏覽") || cleanLabel.contains("觀看")) {
                cleanLabel
            } else {
                "${compact}次曝光"
            }
            return DcardImpressionsDisplay(compact = compact, full = full, isViral = isViral)
        }

        if (effectiveCount == null || effectiveCount <= 0L) return null
        val formatted = formatCountLabel(effectiveCount)
        if (formatted.isEmpty()) return null
        return DcardImpressionsDisplay(compact = formatted, full = "${formatted}次曝光", isViral = isViral)
    }

    /** Validates a Dcard avatar URL: HTTPS only, public dotted host, no credentials, port empty/443, no `.svg`. */
    fun sanitizeAvatarUrl(raw: String?): String? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() && it.length <= 512 } ?: return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        if (!uri.scheme.equals("https", ignoreCase = true)) return null
        if (uri.userInfo != null) return null
        if (uri.port != -1 && uri.port != 443) return null
        val host = uri.host?.lowercase()?.trimEnd('.') ?: return null
        if (!isPublicHostname(host)) return null
        val path = (uri.rawPath ?: "").lowercase()
        if (path.endsWith(".svg")) return null
        return trimmed
    }

    private val INTERNAL_HOST_SUFFIXES = listOf(
        ".localhost", ".local", ".localdomain", ".internal", ".intranet", ".corp", ".lan", ".home", ".private", ".arpa",
    )
    private val NUMERIC_OR_HEX_LABEL_RE = Regex("^(?:\\d+|0x[0-9a-f]+)$", RegexOption.IGNORE_CASE)

    /** Checks whether a hostname is a public dotted host (rejecting localhost, internal TLDs, IPv6 literals, shorthand/octal/hex IPv4, and private/reserved IPv4 ranges). */
    fun isPublicHostname(rawHost: String): Boolean {
        val host = rawHost.lowercase().trim().removePrefix("[").removeSuffix("]").trimEnd('.')
        if (host.isEmpty()) return false
        if (host == "localhost" || host == "metadata.goog" || host == "metadata.google.internal") return false
        if (INTERNAL_HOST_SUFFIXES.any { host.endsWith(it) }) return false
        if (host.contains(':')) return false // reject IPv6 literals
        if (!host.contains('.')) return false

        val labels = host.split('.')
        if (labels.any { it.isEmpty() }) return false
        // Reject shorthand/octal/hex IPv4 forms (e.g. 127.1, 0177.0.0.1, 0x7f.0.0.1, 012.0.0.1)
        if (labels.all { NUMERIC_OR_HEX_LABEL_RE.matches(it) }) {
            if (labels.size != 4) return false
            if (labels.any { it.startsWith("0x", ignoreCase = true) || (it.length > 1 && it.startsWith("0")) }) {
                return false
            }
        }

        val ipv4 = IPV4_RE.matchEntire(host)
        if (ipv4 != null) {
            val a = ipv4.groupValues[1].toIntOrNull() ?: return false
            val b = ipv4.groupValues[2].toIntOrNull() ?: return false
            val c = ipv4.groupValues[3].toIntOrNull() ?: return false
            val d = ipv4.groupValues[4].toIntOrNull() ?: return false
            if (a > 255 || b > 255 || c > 255 || d > 255) return false
            if (a == 0 || a == 10 || a == 127) return false
            if (a == 169 && b == 254) return false
            if (a == 172 && b in 16..31) return false
            if (a == 192 && b == 168) return false
            if (a == 192 && b == 0 && (c == 0 || c == 2)) return false // 192.0.0.0/24, 192.0.2.0/24
            if (a == 198 && (b == 18 || b == 19)) return false // 198.18.0.0/15
            if (a == 198 && b == 51 && c == 100) return false // 198.51.100.0/24
            if (a == 203 && b == 0 && c == 113) return false // 203.0.113.0/24
            if (a == 100 && b in 64..127) return false // CGNAT 100.64.0.0/10
            if (a >= 224) return false // multicast + reserved 240.0.0.0/4
        }
        return true
    }

    /**
     * Returns a unique author identity key (`"op"` or `"persona:<handle>"`) ONLY when a Dcard comment author
     * is uniquely identifiable (OP or `@handle` persona). School/department/anonymous authors return `null`.
     */
    fun uniqueCommentAuthorKey(author: String, isHost: Boolean, authorKey: String?): String? {
        val cleanKey = authorKey?.trim()
        if (isHost || cleanKey.equals("op", ignoreCase = true)) return "op"
        if (cleanKey != null && cleanKey.startsWith("persona:", ignoreCase = true)) {
            val handle = cleanKey.substringAfter(':').trim().trimStart('@').lowercase()
            if (handle.isNotEmpty()) return "persona:$handle"
        }
        val m = PERSONA_HANDLE_RE.find(author.trim())
        if (m != null) {
            val handle = m.groupValues[1].trim().lowercase()
            if (handle.isNotEmpty()) return "persona:$handle"
        }
        return null
    }

    /**
     * Orders Dcard comments according to `sortMode`:
     * - `"dcard"` (default): `Pinned by OP` -> `Popular comments` (explicit `isPopular` up to 10, else if `>= 4`
     *   non-pinned comments then top 3 with `likeCount >= 5`) -> `All comments` (remaining by `floor` asc),
     *   strictly deduplicated by `floor`.
     * - `"oldest"`: all by `floor` asc.
     * - `"newest"`: all by `floor` desc.
     * - `"likes"`: all by `likeCount` desc, `floor` asc.
     */
    fun orderComments(comments: List<DcardComment>, sortMode: String = "dcard"): List<DcardCommentSection> {
        if (comments.isEmpty()) return emptyList()
        val deduped = comments.distinctBy { it.floor }
        return when (sortMode) {
            "oldest" -> listOf(DcardCommentSection("all", "All comments", deduped.sortedBy { it.floor }))
            "newest" -> listOf(DcardCommentSection("all", "All comments", deduped.sortedByDescending { it.floor }))
            "likes" -> listOf(
                DcardCommentSection(
                    "all",
                    "All comments",
                    deduped.sortedWith(compareByDescending<DcardComment> { it.likeCount ?: 0 }.thenBy { it.floor }),
                ),
            )
            else -> {
                val pinned = deduped.filter { it.isPinned }.sortedBy { it.floor }
                val pinnedFloors = pinned.mapTo(HashSet()) { it.floor }
                val nonPinned = deduped.filter { it.floor !in pinnedFloors }
                val explicitPopular = nonPinned.filter { it.isPopular }
                val popular = when {
                    explicitPopular.isNotEmpty() -> explicitPopular
                        .sortedWith(compareByDescending<DcardComment> { it.likeCount ?: 0 }.thenBy { it.floor })
                        .take(10)
                    nonPinned.size >= 4 -> nonPinned
                        .filter { (it.likeCount ?: 0) >= 5 }
                        .sortedWith(compareByDescending<DcardComment> { it.likeCount ?: 0 }.thenBy { it.floor })
                        .take(3)
                    else -> emptyList()
                }
                val usedFloors = HashSet<Int>(pinnedFloors)
                popular.forEach { usedFloors.add(it.floor) }
                val rest = nonPinned.filter { it.floor !in usedFloors }.sortedBy { it.floor }

                buildList {
                    if (pinned.isNotEmpty()) add(DcardCommentSection("pinned", "Pinned by OP", pinned))
                    if (popular.isNotEmpty()) add(DcardCommentSection("popular", "Popular comments", popular))
                    if (rest.isNotEmpty()) add(DcardCommentSection("all", "All comments", rest))
                }
            }
        }
    }
}
