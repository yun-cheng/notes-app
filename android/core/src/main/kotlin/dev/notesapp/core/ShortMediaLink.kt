package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import java.net.URI
import java.time.Instant
import java.time.ZoneOffset

data class ShortMediaMatch(
    val host: String, // "lurl.cc" | "myppt.cc" | "ppt.cc" | "meee.com.tw" | "duk.tw" | "risu.io"
    val code: String,
    val canonicalUrl: String,
)

@Serializable
data class ShortMediaResolveResponse(
    val status: String, // "ok" | "password_required" | "external_only"
    val url: String = "",
    val host: String = "",
    val images: List<String> = emptyList(),
    val videos: List<String> = emptyList(),
    val poster: String? = null,
    val mediaKind: String? = null, // "image" | "video" | "mixed"
    val title: String? = null,
    val description: String? = null,
    val uploadDate: String? = null,
    val fileSize: String? = null,
    val expiresText: String? = null,
    val passwordProtected: Boolean = false,
    val unlockedWith: String? = null,
    val triedPasswords: List<String> = emptyList(),
    val wrongPassword: Boolean = false,
    val reason: String? = null, // "challenge" | "expired" | "video" | "no_image" | "unreachable"
    val message: String? = null,
)

/**
 * Matching and Taipei UTC+8 date-password derivation for allowlisted Taiwan short-media hosts
 * (`lurl.cc`, `myppt.cc`, `ppt.cc`, `meee.com.tw`, `duk.tw`, `risu.io`),
 * matching Web's `src/domain/shortMediaLink.ts`.
 */
object ShortMediaLink {
    private const val TAIPEI_OFFSET_MS = 8L * 3_600_000L
    private const val DAY_MS = 24L * 3_600_000L
    private val TRAILING_PUNCT_RE = Regex("[.,;:!?)\\]）】」』》。，、；：！？]+$")
    private val CODE_RE = Regex("^[A-Za-z0-9_-]{3,40}$")
    private val RASTER_EXT_RE = Regex("\\.(?:jpe?g|png|webp|gif|avif|bmp|heic|heif)$", RegexOption.IGNORE_CASE)
    private val STATIC_OG_PATH_RE = Regex("(?:^|/)(?:images?|static|assets|og|share|meta|logo|brand|default)\\b", RegexOption.IGNORE_CASE)
    private val BARE_URL_RE = Regex("https?://[^\\s<>\"'\\]）」。，、]+", RegexOption.IGNORE_CASE)
    private val MEEE_SUBPATH_PREFIXES = setOf("a", "v", "album", "s", "p")

    private val RESERVED_PATHS = setOf(
        "about", "api", "contact", "dmca", "faq", "help", "img", "index", "index.php",
        "login", "logout", "member", "policy", "privacy", "register", "report", "robots.txt",
        "service", "signin", "signup", "terms", "tos", "upload", "video",
    )

    /**
     * Parses and validates an allowlisted short-media share page URL (`lurl.cc`, `myppt.cc`, `ppt.cc`,
     * `duk.tw`, `risu.io`, and 2-segment `meee.com.tw/<a|v|album|s|p>/<code>` routes).
     * Single-segment `meee.com.tw/<id>` returns `null` so direct inline image expansion (`i.meee.com.tw/<id>.jpg`) keeps working.
     */
    fun parse(raw: String?): ShortMediaMatch? {
        val trimmed = raw?.trim()?.replace(TRAILING_PUNCT_RE, "")?.takeIf { it.isNotEmpty() && it.length <= 512 } ?: return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (uri.userInfo != null) return null
        if (uri.port != -1 && uri.port != 80 && uri.port != 443) return null
        val rawHost = uri.host?.lowercase() ?: return null
        val host = when (rawHost) {
            "lurl.cc", "www.lurl.cc" -> "lurl.cc"
            "myppt.cc", "www.myppt.cc" -> "myppt.cc"
            "ppt.cc", "www.ppt.cc" -> "ppt.cc"
            "meee.com.tw", "www.meee.com.tw" -> "meee.com.tw"
            "duk.tw", "www.duk.tw" -> "duk.tw"
            "risu.io", "www.risu.io" -> "risu.io"
            else -> return null
        }
        val segments = (uri.rawPath ?: "").split('/').filter { it.isNotEmpty() }
        if (host == "meee.com.tw") {
            if (segments.size != 2) return null
            val prefix = segments[0].lowercase()
            val code = segments[1]
            if (prefix !in MEEE_SUBPATH_PREFIXES || !CODE_RE.matches(code) || RASTER_EXT_RE.containsMatchIn(code)) {
                return null
            }
            return ShortMediaMatch(host = host, code = code, canonicalUrl = "https://$host/$prefix/$code")
        }
        if (segments.size != 1) return null
        val code = segments[0]
        if (!CODE_RE.matches(code)) return null
        if (RASTER_EXT_RE.containsMatchIn(code)) return null
        if (code.lowercase() in RESERVED_PATHS) return null
        return ShortMediaMatch(host = host, code = code, canonicalUrl = "https://$host/$code")
    }

    fun isShortMediaUrl(raw: String?): Boolean = parse(raw) != null

    /**
     * True for generic link-card / site-hosted preview URLs on allowlisted short-media hosts
     * (suppresses generic OG cards while keeping direct image URLs like `i.meee.com.tw/<id>.jpg`,
     * single-segment `meee.com.tw/<id>`, and `duk.tw/<id>.jpg` working inline).
     */
    fun isHostedUrl(raw: String?): Boolean {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        val host = uri.host?.lowercase() ?: return false
        if (
            host == "lurl.cc" || host.endsWith(".lurl.cc") ||
            host == "myppt.cc" || host.endsWith(".myppt.cc") ||
            host == "ppt.cc" || host.endsWith(".ppt.cc") ||
            host == "risu.io" || host.endsWith(".risu.io")
        ) {
            return true
        }
        val path = uri.rawPath ?: ""
        if (host == "meee.com.tw" || host == "www.meee.com.tw") {
            val segs = path.split('/').filter { it.isNotEmpty() }
            if (segs.size == 2 && segs[0].lowercase() in MEEE_SUBPATH_PREFIXES) return true
            return STATIC_OG_PATH_RE.containsMatchIn(path)
        }
        if (host == "duk.tw" || host == "www.duk.tw") {
            if (RASTER_EXT_RE.containsMatchIn(path)) {
                return STATIC_OG_PATH_RE.containsMatchIn(path)
            }
            return true
        }
        return false
    }

    /** Extracts unique allowlisted short-media links from TipTap docs and optional extra texts (capped at [maxLinks]). */
    fun extractFromDocs(
        docs: List<JsonElement?>,
        maxLinks: Int = 12,
        extraTexts: List<String?> = emptyList(),
    ): List<ShortMediaMatch> {
        if (maxLinks <= 0) return emptyList()
        val out = ArrayList<ShortMediaMatch>(minOf(maxLinks, 4))
        val seen = HashSet<String>()
        fun add(raw: String?) {
            if (out.size >= maxLinks) return
            val parsed = parse(raw) ?: return
            if (seen.add(parsed.canonicalUrl)) out.add(parsed)
        }
        for (txt in extraTexts) {
            if (txt.isNullOrBlank() || out.size >= maxLinks) continue
            for (m in BARE_URL_RE.findAll(txt)) add(m.value)
        }
        fun walk(node: JsonElement?) {
            if (node == null || out.size >= maxLinks) return
            when (Doc.type(node)) {
                "codeBlock" -> return
                "image" -> {
                    add(node["attrs"]["src"].str)
                    return
                }
                "text" -> {
                    val linkHref = node["marks"].arr?.firstOrNull { it["type"].str == "link" }?.get("attrs")?.get("href").str
                    if (linkHref != null) {
                        add(linkHref)
                    } else {
                        val txt = node["text"].str.orEmpty()
                        if (txt.contains("http://", ignoreCase = true) || txt.contains("https://", ignoreCase = true)) {
                            for (m in BARE_URL_RE.findAll(txt)) add(m.value)
                        }
                    }
                    return
                }
            }
            node["content"].arr?.forEach(::walk)
        }
        for (doc in docs) walk(doc)
        return out
    }

    /** Formats epoch ms into a 4-digit Taiwan UTC+8 `MMDD` password candidate. */
    fun formatTaipeiMmdd(epochMs: Long): String {
        val dt = Instant.ofEpochMilli(epochMs + TAIPEI_OFFSET_MS).atOffset(ZoneOffset.UTC)
        return String.format(java.util.Locale.US, "%02d%02d", dt.monthValue, dt.dayOfMonth)
    }

    /** Returns up to 4 deduplicated `MMDD` password candidates in order: `[postCreatedAt, now, now - 24h]`. */
    fun buildDatePasswordCandidates(postCreatedAt: Long? = null, nowMs: Long = System.currentTimeMillis()): List<String> {
        val out = LinkedHashSet<String>()
        if (postCreatedAt != null && postCreatedAt > 0L) out.add(formatTaipeiMmdd(postCreatedAt))
        out.add(formatTaipeiMmdd(nowMs))
        out.add(formatTaipeiMmdd(nowMs - DAY_MS))
        return out.take(4)
    }
}
