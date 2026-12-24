package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import java.net.URI
import java.time.Instant
import java.time.ZoneOffset

data class ShortMediaMatch(
    val host: String, // "lurl.cc" | "myppt.cc" | "ppt.cc" | "meee.com.tw" | "duk.tw" | "risu.io" | "drrop.cc" | "oktw.cc"
    val code: String,
    val canonicalUrl: String,
) {
    /** Full canonical host + path without scheme (e.g. `drrop.cc/v/abc123`, `meee.com.tw/a/abc123`, `oktw.cc/xyz99`). */
    val displayPath: String
        get() = canonicalUrl.removePrefix("https://").removePrefix("http://")
}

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
 * (`lurl.cc`, `myppt.cc`, `ppt.cc`, `meee.com.tw`, `duk.tw`, `risu.io`, `drrop.cc`, `oktw.cc`),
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
    // Intentionally excludes "d" (`drrop.cc/d/<token>` is the uploader's self-serve delete link).
    private val DRROP_SUBPATH_PREFIXES = setOf("v", "l", "f", "i", "p", "s", "a")

    private val SHORT_MEDIA_ROOT_HOSTS = setOf(
        "lurl.cc",
        "myppt.cc",
        "ppt.cc",
        "meee.com.tw",
        "duk.tw",
        "risu.io",
        "drrop.cc",
        "oktw.cc",
    )

    private val HOST_MAP = mapOf(
        "lurl.cc" to "lurl.cc",
        "www.lurl.cc" to "lurl.cc",
        "myppt.cc" to "myppt.cc",
        "www.myppt.cc" to "myppt.cc",
        "ppt.cc" to "ppt.cc",
        "www.ppt.cc" to "ppt.cc",
        "meee.com.tw" to "meee.com.tw",
        "www.meee.com.tw" to "meee.com.tw",
        "duk.tw" to "duk.tw",
        "www.duk.tw" to "duk.tw",
        "risu.io" to "risu.io",
        "www.risu.io" to "risu.io",
        "drrop.cc" to "drrop.cc",
        "www.drrop.cc" to "drrop.cc",
        "oktw.cc" to "oktw.cc",
        "www.oktw.cc" to "oktw.cc",
    )

    private val RESERVED_PATHS = setOf(
        "about", "abuse", "account", "admin", "api", "contact", "dashboard", "del", "delete",
        "destroy", "dmca", "edit", "faq", "help", "img", "index", "index.php", "login", "logout",
        "manage", "member", "policy", "privacy", "profile", "register", "remove", "report",
        "revoke", "robots.txt", "service", "settings", "signin", "signup", "terms", "tos",
        "upload", "video",
    )

    private val DESTRUCTIVE_PATH_RE = Regex(
        "(?:^|/)(?:d|del|delete|remove|destroy|revoke|manage|admin|edit|report|abuse|logout)(?:/|$)",
        RegexOption.IGNORE_CASE,
    )

    private val DESTRUCTIVE_QUERY_RE = Regex(
        "(?:^|[?&])(?:action|mode|op|cmd)=(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)\\b|(?:^|[?&])(?:delete|del|remove|destroy|revoke|manage)=",
        RegexOption.IGNORE_CASE,
    )

    private fun isShortMediaHostFamily(hostname: String): Boolean {
        val h = hostname.lowercase().trimEnd('.')
        return SHORT_MEDIA_ROOT_HOSTS.any { root -> h == root || h.endsWith(".$root") }
    }

    private val LOOSE_HTTP_URL_RE = Regex("^https?://([^/?#]+)(/[^?#]*)?(\\?[^#]*)?", RegexOption.IGNORE_CASE)

    /**
     * Leniently percent-decodes valid `%XX` hex pairs without converting `+` to space, leaving any
     * malformed `%` sequences literal so a trailing `%ZZ` cannot bypass decoding an earlier `%64`.
     */
    private fun percentDecodeLenient(raw: String): String {
        if ('%' !in raw) return raw
        val bytes = java.io.ByteArrayOutputStream(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            if (ch == '%' && i + 2 < raw.length) {
                val hi = Character.digit(raw[i + 1], 16)
                val lo = Character.digit(raw[i + 2], 16)
                if (hi >= 0 && lo >= 0) {
                    bytes.write((hi shl 4) or lo)
                    i += 3
                    continue
                }
            }
            for (b in ch.toString().toByteArray(Charsets.UTF_8)) bytes.write(b.toInt() and 0xFF)
            i++
        }
        return String(bytes.toByteArray(), Charsets.UTF_8)
    }

    /**
     * Extracts `(host, rawPath, rawQueryWithQuestionMark)` from an `http(s)` URL, falling back to
     * loose WHATWG-style authority/path splitting when `java.net.URI` rejects non-RFC-2396 chars
     * (spaces, `|`, `[`/`]`, malformed `%ZZ`, backslashes, or underscores in hostnames).
     */
    private fun extractHttpPartsForSafety(raw: String): Triple<String, String, String>? {
        val normalized = raw.trim().replace('\\', '/')
        if (normalized.isEmpty()) return null
        val uri = runCatching { URI(normalized) }.getOrNull()
        val uriScheme = uri?.scheme?.lowercase()
        val uriHost = uri?.host
        if (uri != null && (uriScheme == "http" || uriScheme == "https") && !uriHost.isNullOrBlank()) {
            return Triple(uriHost, uri.rawPath.orEmpty(), uri.rawQuery?.let { "?$it" }.orEmpty())
        }
        val m = LOOSE_HTTP_URL_RE.find(normalized) ?: return null
        val authority = m.groupValues[1]
        val hostPort = authority.substringAfterLast('@')
        val host = if (hostPort.startsWith('[')) {
            hostPort.substringBefore(']') + "]"
        } else {
            hostPort.substringBefore(':')
        }.trim()
        if (host.isEmpty()) return null
        return Triple(host, m.groupValues[2], m.groupValues[3])
    }

    /**
     * True when [raw] targets a destructive/management endpoint on an allowlisted short-media host or subdomain
     * (e.g. `drrop.cc/d/<token>`, `/delete/...`, `/manage/...`, percent-encoded `/%64/...`, backslash paths,
     * non-RFC-2396 URLs with spaces/`%ZZ`, or `?action=delete`).
     * Callers (`unfurl`, `fetchPicture`, `resolveShortMedia`, `LinkCard`, `FeedRemoteImages`, `WebImages`)
     * must NEVER auto-fetch, preview, redirect to, or unfurl these URLs.
     */
    fun isDestructiveUrl(raw: String?): Boolean {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val (host, rawPath, rawQuery) = extractHttpPartsForSafety(trimmed) ?: return false
        if (!isShortMediaHostFamily(host)) return false
        if (DESTRUCTIVE_PATH_RE.containsMatchIn(rawPath)) return true
        val decodedPath = percentDecodeLenient(rawPath)
        if (decodedPath != rawPath && DESTRUCTIVE_PATH_RE.containsMatchIn(decodedPath)) {
            return true
        }
        if (rawQuery.isNotEmpty()) {
            if (DESTRUCTIVE_QUERY_RE.containsMatchIn(rawQuery)) return true
            val decodedQuery = percentDecodeLenient(rawQuery)
            if (decodedQuery != rawQuery && DESTRUCTIVE_QUERY_RE.containsMatchIn(decodedQuery)) {
                return true
            }
        }
        return false
    }

    /**
     * Parses and validates an allowlisted short-media share page URL (`lurl.cc`, `myppt.cc`, `ppt.cc`,
     * `duk.tw`, `risu.io`, `drrop.cc` 1- & 2-segment routes, `oktw.cc`, and 2-segment `meee.com.tw/<a|v|album|s|p>/<code>`).
     * Rejects destructive/management URLs (e.g. `drrop.cc/d/<token>`), explicit non-default/cross-scheme ports,
     * embedded credentials, raster image files, and reserved site routes.
     * Single-segment `meee.com.tw/<id>` returns `null` so direct inline image expansion (`i.meee.com.tw/<id>.jpg`) keeps working.
     */
    fun parse(raw: String?): ShortMediaMatch? {
        val trimmed = raw?.trim()?.replace(TRAILING_PUNCT_RE, "")?.takeIf { it.isNotEmpty() && it.length <= 512 } ?: return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (uri.userInfo != null) return null
        val defaultPort = if (scheme == "https") 443 else 80
        if (uri.port != -1 && uri.port != defaultPort) return null
        if (isDestructiveUrl(trimmed)) return null
        val rawHost = uri.host?.lowercase() ?: return null
        val host = HOST_MAP[rawHost] ?: return null
        val segments = (uri.rawPath ?: "").split('/').filter { it.isNotEmpty() }
        if (host == "meee.com.tw") {
            if (segments.size != 2) return null
            val prefix = segments[0].lowercase()
            val code = segments[1]
            if (
                prefix !in MEEE_SUBPATH_PREFIXES ||
                !CODE_RE.matches(code) ||
                RASTER_EXT_RE.containsMatchIn(code) ||
                code.lowercase() in RESERVED_PATHS
            ) {
                return null
            }
            return ShortMediaMatch(host = host, code = code, canonicalUrl = "https://$host/$prefix/$code")
        }
        if (host == "drrop.cc" && segments.size == 2) {
            val prefix = segments[0].lowercase()
            val code = segments[1]
            if (
                prefix !in DRROP_SUBPATH_PREFIXES ||
                !CODE_RE.matches(code) ||
                RASTER_EXT_RE.containsMatchIn(code) ||
                code.lowercase() in RESERVED_PATHS
            ) {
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
     * single-segment `meee.com.tw/<id>`, `ppt.cc/<id>@.jpg`, `duk.tw/<id>.jpg`,
     * `cdn.drrop.cc/images/a.jpg`, and `i.oktw.cc/a.webp` working inline).
     */
    fun isHostedUrl(raw: String?): Boolean {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        val host = uri.host?.lowercase()?.trimEnd('.') ?: return false
        if (
            host == "lurl.cc" || host.endsWith(".lurl.cc") ||
            host == "myppt.cc" || host.endsWith(".myppt.cc") ||
            host == "risu.io" || host.endsWith(".risu.io")
        ) {
            return true
        }
        val path = uri.rawPath ?: ""
        if (host == "ppt.cc" || host.endsWith(".ppt.cc")) {
            if (RASTER_EXT_RE.containsMatchIn(path)) {
                return STATIC_OG_PATH_RE.containsMatchIn(path)
            }
            return true
        }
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
        if (host == "drrop.cc" || host == "www.drrop.cc" || host == "oktw.cc" || host == "www.oktw.cc") {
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
