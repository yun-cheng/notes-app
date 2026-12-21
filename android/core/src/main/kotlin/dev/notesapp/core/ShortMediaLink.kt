package dev.notesapp.core

import kotlinx.serialization.Serializable
import java.net.URI
import java.time.Instant
import java.time.ZoneOffset

data class ShortMediaMatch(
    val host: String, // "lurl.cc" | "myppt.cc"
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
 * Matching and Taipei UTC+8 date-password derivation for allowlisted `lurl.cc` / `myppt.cc` short-media links,
 * matching Web's `src/domain/shortMediaLink.ts`.
 */
object ShortMediaLink {
    private const val TAIPEI_OFFSET_MS = 8L * 3_600_000L
    private const val DAY_MS = 24L * 3_600_000L
    private val TRAILING_PUNCT_RE = Regex("[.,;:!?)\\]）】」』》。，、；：！？]+$")
    private val CODE_RE = Regex("^[A-Za-z0-9_-]{3,40}$")
    private val RASTER_EXT_RE = Regex("\\.(?:jpe?g|png|webp|gif|avif|bmp|heic|heif)$", RegexOption.IGNORE_CASE)

    private val RESERVED_PATHS = setOf(
        "about", "api", "contact", "dmca", "faq", "help", "img", "index", "index.php",
        "login", "logout", "member", "policy", "privacy", "register", "report", "robots.txt",
        "service", "signin", "signup", "terms", "tos", "upload", "video",
    )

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
            else -> return null
        }
        val segments = (uri.rawPath ?: "").split('/').filter { it.isNotEmpty() }
        if (segments.size != 1) return null
        val code = segments[0]
        if (!CODE_RE.matches(code)) return null
        if (RASTER_EXT_RE.containsMatchIn(code)) return null
        if (code.lowercase() in RESERVED_PATHS) return null
        return ShortMediaMatch(host = host, code = code, canonicalUrl = "https://$host/$code")
    }

    fun isShortMediaUrl(raw: String?): Boolean = parse(raw) != null

    /** True for any URL hosted on `lurl.cc`, `*.lurl.cc`, `myppt.cc`, or `*.myppt.cc` (suppresses generic OG cards). */
    fun isHostedUrl(raw: String?): Boolean {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val host = runCatching { URI(trimmed).host?.lowercase() }.getOrNull() ?: return false
        return host == "lurl.cc" || host.endsWith(".lurl.cc") || host == "myppt.cc" || host.endsWith(".myppt.cc")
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
