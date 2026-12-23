package dev.notesapp.app

import android.content.ClipData
import android.content.ClipboardManager
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Comment
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.Block
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.Label
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.DcardParser
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedDisplay
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.PttPushTone
import dev.notesapp.core.ServerApi
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultChatSettings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import javax.net.ssl.HttpsURLConnection

/** Quick filter applied inside a Feed Space by tapping a breadcrumb (`source`, `category`) or Dcard `#topic`. */
data class FeedQuickFilter(
    val vaultId: String,
    val kind: Kind,
    val value: String,
    val label: String,
) {
    enum class Kind { SOURCE, CATEGORY, TOPIC }

    fun matches(card: Card, currentSpaceName: String?): Boolean {
        val feed = card.feed ?: return false
        return when (kind) {
            Kind.SOURCE -> FeedDisplay.formatFeedSourceLabel(feed).equals(value, ignoreCase = true)
            Kind.CATEGORY -> FeedDisplay.parseFeedTitle(feed, card.title).first?.equals(value, ignoreCase = true) == true
            Kind.TOPIC -> feed.dcardTopics.any { it.equals(value, ignoreCase = true) }
        }
    }
}

/**
 * Shared remote image loader for Feed cards, post bodies, and comments:
 * - Validates public host (SSRF-safe)
 * - Upgrades `http://` -> `https://` directly first
 * - Cascades Dcard megapx variant fallbacks (`/full.jpeg`, `/orig.jpeg`, `/1280.webp`, `/640.jpeg`)
 * - Falls back to `POST /api/fetch-image` (`api.fetchPicture`) for `http://` or `proxyOnError = true` (Referer-protected short-media)
 * - Bounded in-memory LRU cache (`60` bitmaps, `200` failed URLs) cleared on account switch.
 */
object FeedRemoteImages {
    private const val MAX_BYTES = 4 * 1024 * 1024
    private const val MAX_DECODE_DIM = 16_384
    private const val MAX_DECODE_PIXELS = 64_000_000L
    private const val MAX_REDIRECTS = 3
    private const val MAX_FAILED = 200
    private val cache = object : LruCache<String, ImageBitmap>(24 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ImageBitmap): Int =
            (value.width.toLong() * value.height.toLong() * 4L).coerceIn(1L, Int.MAX_VALUE.toLong()).toInt()
    }
    private val failed = LinkedHashSet<String>()
    private val failedLock = Any()
    private val sem = Semaphore(4)

    fun cached(url: String): ImageBitmap? = cache.get(url)

    fun isFailed(key: String): Boolean = synchronized(failedLock) { key in failed }

    fun clearCache() {
        cache.evictAll()
        synchronized(failedLock) { failed.clear() }
    }

    private fun markFailed(key: String) {
        synchronized(failedLock) {
            if (failed.size >= MAX_FAILED) {
                failed.iterator().let { if (it.hasNext()) { it.next(); it.remove() } }
            }
            failed.add(key)
        }
    }

    private fun isPublicInet(addr: InetAddress): Boolean {
        if (addr.isAnyLocalAddress || addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isSiteLocalAddress || addr.isMulticastAddress) {
            return false
        }
        val raw = addr.address
        if (addr is Inet4Address && raw.size == 4) {
            val b0 = raw[0].toInt() and 0xFF
            val b1 = raw[1].toInt() and 0xFF
            val b2 = raw[2].toInt() and 0xFF
            if (b0 == 0 || b0 == 10 || b0 == 127 || b0 >= 224) return false
            if (b0 == 100 && b1 in 64..127) return false
            if (b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2)) return false
            if (b0 == 198 && (b1 == 18 || b1 == 19)) return false
            if (b0 == 198 && b1 == 51 && b2 == 100) return false
            if (b0 == 203 && b1 == 0 && b2 == 113) return false
        } else if (addr is Inet6Address && raw.size == 16) {
            val b0 = raw[0].toInt() and 0xFF
            if ((b0 and 0xFE) == 0xFC) return false
        }
        return true
    }

    private fun decodeBytes(bytes: ByteArray, maxDim: Int): ImageBitmap? {
        if (bytes.isEmpty() || bytes.size > MAX_BYTES) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        if (bounds.outWidth > MAX_DECODE_DIM || bounds.outHeight > MAX_DECODE_DIM) return null
        if (bounds.outWidth.toLong() * bounds.outHeight.toLong() > MAX_DECODE_PIXELS) return null
        var sample = 1
        while (bounds.outWidth / sample > maxDim || bounds.outHeight / sample > maxDim) sample *= 2
        return BitmapFactory.decodeByteArray(
            bytes,
            0,
            bytes.size,
            BitmapFactory.Options().apply { inSampleSize = sample },
        )?.asImageBitmap()
    }

    private enum class DirectFetchResult { BLOCKED_PRIVATE, FAILED }

    private fun fetchDirectHttps(url: String, maxDim: Int): Pair<ImageBitmap?, DirectFetchResult?> {
        var current = url
        for (hop in 0..MAX_REDIRECTS) {
            val safe = PttFeeds.safeHttpUrl(current) ?: return null to DirectFetchResult.FAILED
            val uri = runCatching { URI(safe) }.getOrNull() ?: return null to DirectFetchResult.FAILED
            // Validate host, public IP, and port BEFORE checking scheme so a 302 redirect to http://127.0.0.1
            // returns BLOCKED_PRIVATE instead of FAILED (which would otherwise fall through to the server proxy).
            val host = uri.host?.takeIf { it.isNotBlank() } ?: return null to DirectFetchResult.FAILED
            if (!DcardParser.isPublicHostname(host)) return null to DirectFetchResult.BLOCKED_PRIVATE
            if (uri.port != -1 && uri.port != 80 && uri.port != 443) return null to DirectFetchResult.BLOCKED_PRIVATE
            val addrs = runCatching { InetAddress.getAllByName(host) }.getOrNull() ?: return null to DirectFetchResult.FAILED
            if (addrs.isEmpty() || addrs.any { !isPublicInet(it) }) return null to DirectFetchResult.BLOCKED_PRIVATE
            if (!uri.scheme.equals("https", ignoreCase = true) || (uri.port != -1 && uri.port != 443)) {
                return null to DirectFetchResult.FAILED
            }

            val conn = uri.toURL().openConnection() as? HttpsURLConnection ?: return null to DirectFetchResult.FAILED
            conn.connectTimeout = 6_000
            conn.readTimeout = 8_000
            conn.instanceFollowRedirects = false
            conn.setRequestProperty("User-Agent", "Mozilla/5.0")
            try {
                val code = conn.responseCode
                if (code in 300..399) {
                    val loc = conn.getHeaderField("Location")?.trim() ?: return null to DirectFetchResult.FAILED
                    if (hop == MAX_REDIRECTS) return null to DirectFetchResult.FAILED
                    current = uri.resolve(loc).toString()
                    continue
                }
                if (code !in 200..299) return null to DirectFetchResult.FAILED
                val ct = conn.contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
                if (ct.isNotEmpty() && !ct.startsWith("image/")) return null to DirectFetchResult.FAILED
                if (conn.contentLengthLong > MAX_BYTES) return null to DirectFetchResult.FAILED

                val bytes = conn.inputStream.use { input ->
                    val out = ByteArrayOutputStream()
                    val buf = ByteArray(8192)
                    var total = 0
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        total += n
                        if (total > MAX_BYTES) return null to DirectFetchResult.FAILED
                        out.write(buf, 0, n)
                    }
                    out.toByteArray()
                }
                val bmp = decodeBytes(bytes, maxDim)
                return if (bmp != null) bmp to null else null to DirectFetchResult.FAILED
            } finally {
                conn.disconnect()
            }
        }
        return null to DirectFetchResult.FAILED
    }

    suspend fun load(
        rawUrl: String,
        api: ServerApi,
        proxyOnError: Boolean = false,
        allowProxy: Boolean = false,
        maxDim: Int = 1080,
    ): ImageBitmap? {
        val normalized = FeedDisplay.normalizeDcardMegapxImageUrl(rawUrl) ?: PttFeeds.safeHttpUrl(rawUrl) ?: return null
        val cacheKey = "$normalized|$maxDim"
        val failKey = "$cacheKey|$allowProxy|$proxyOnError"
        cache.get(cacheKey)?.let { return it }
        if (isFailed(failKey)) return null

        val parsedUri = runCatching { URI(normalized) }.getOrNull() ?: return null
        val host = parsedUri.host ?: return null
        if (parsedUri.port != -1 && parsedUri.port != 80 && parsedUri.port != 443) return null
        if (!DcardParser.isPublicHostname(host)) return null

        return sem.withPermit {
            cache.get(cacheKey)?.let { return@withPermit it }
            if (isFailed(failKey)) return@withPermit null
            withContext(Dispatchers.IO) {
                try {
                    val isHttp = normalized.startsWith("http://", ignoreCase = true)
                    val firstDirect = if (isHttp) "https://" + normalized.substring(7) else normalized
                    val candidates = buildList {
                        add(firstDirect)
                        addAll(FeedDisplay.dcardMegapxFallbackUrls(firstDirect))
                    }.distinct()

                    var blockedPrivate = false
                    for (cand in candidates) {
                        val (bmp, err) = runCatching { fetchDirectHttps(cand, maxDim) }.getOrDefault(null to DirectFetchResult.FAILED)
                        if (bmp != null) {
                            cache.put(cacheKey, bmp)
                            return@withContext bmp
                        }
                        if (err == DirectFetchResult.BLOCKED_PRIVATE) {
                            blockedPrivate = true
                            break
                        }
                    }

                    // Fallback to server proxy (`POST /api/fetch-image`) ONLY when explicitly allowed (non-E2EE, non-view-only, public host).
                    if (!blockedPrivate && allowProxy && (isHttp || proxyOnError)) {
                        val proxied = runCatching { api.fetchPicture(normalized) }.getOrNull()
                        val bmp = proxied?.let { decodeBytes(it, maxDim) }
                        if (bmp != null) {
                            cache.put(cacheKey, bmp)
                            return@withContext bmp
                        }
                    }

                    markFailed(failKey)
                    null
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    markFailed(failKey)
                    null
                }
            }
        }
    }
}

/** Displays a remote feed image with Dcard megapx & `http://` -> `/api/fetch-image` fallback (when `allowProxy` is true) and broken-link fallback. */
@Composable
fun FeedRemoteImage(
    url: String,
    contentDescription: String,
    modifier: Modifier = Modifier,
    contentScale: ContentScale = ContentScale.Crop,
    proxyOnError: Boolean = false,
    allowProxy: Boolean = false,
    maxDim: Int = 1080,
    showBrokenLink: Boolean = true,
    onClick: (() -> Unit)? = null,
) {
    val model = LocalModel.current
    val uriHandler = LocalUriHandler.current
    val cacheKey = "${FeedDisplay.normalizeDcardMegapxImageUrl(url) ?: url}|$maxDim"
    val failKey = "$cacheKey|$allowProxy|$proxyOnError"
    var resolved by remember(failKey) { mutableStateOf(FeedRemoteImages.cached(cacheKey) != null || FeedRemoteImages.isFailed(failKey)) }
    val bmp by produceState<ImageBitmap?>(initialValue = FeedRemoteImages.cached(cacheKey), key1 = cacheKey, key2 = proxyOnError, key3 = allowProxy) {
        val hit = FeedRemoteImages.cached(cacheKey)
        if (hit != null) {
            value = hit
            resolved = true
        } else {
            value = FeedRemoteImages.load(url, model.api, proxyOnError = proxyOnError, allowProxy = allowProxy, maxDim = maxDim)
            resolved = true
        }
    }

    val bitmap = bmp
    if (bitmap != null) {
        Image(
            bitmap = bitmap,
            contentDescription = contentDescription,
            contentScale = contentScale,
            modifier = modifier
                .clip(RoundedCornerShape(8.dp))
                .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
        )
    } else if (!resolved) {
        Box(
            modifier
                .clip(RoundedCornerShape(8.dp))
                .background(Theme.sunken)
                .border(1.dp, Theme.line, RoundedCornerShape(8.dp)),
        )
    } else if (showBrokenLink) {
        val safe = PttFeeds.safeHttpUrl(url)
        if (safe != null) {
            Text(
                text = safe,
                fontSize = 12.sp,
                color = Theme.accent,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(Theme.sunken)
                    .clickable { runCatching { uriHandler.openUri(safe) } }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
    }
}

private val AVATAR_SEED_PALETTE_LIGHT = listOf(
    Color(0xFF1D6FD6) to Color(0xFFE6F1FE),
    Color(0xFF0E7490) to Color(0xFFE0F7FA),
    Color(0xFF15803D) to Color(0xFFE8F8EE),
    Color(0xFFB45309) to Color(0xFFFEF3C7),
    Color(0xFF7C3AED) to Color(0xFFF3E8FF),
    Color(0xFFBE185D) to Color(0xFFFCE7F3),
)

private val AVATAR_SEED_PALETTE_DARK = listOf(
    Color(0xFF7CC0FF) to Color(0x333B82F6),
    Color(0xFF67E8F9) to Color(0x3306B6D4),
    Color(0xFF86EFAC) to Color(0x3322C55E),
    Color(0xFFFDE047) to Color(0x33EAB308),
    Color(0xFFC4B5FD) to Color(0x338B5CF6),
    Color(0xFFF9A8C6) to Color(0x33EC4899),
)

/**
 * Custom persona + gender-initial avatar matching Web's `FeedAvatar.tsx`:
 * - Renders verified HTTPS custom avatar image when present (falling back to initial on error).
 * - Uses M (blue) / F (pink) gender tints when `gender` is `"M"` or `"F"`, else deterministic palette color.
 */
@Composable
fun FeedAvatar(
    name: String?,
    gender: String? = null,
    avatarUrl: String? = null,
    seed: String? = null,
    size: Dp = 36.dp,
) {
    val model = LocalModel.current
    val safeAvatar = remember(avatarUrl) { DcardParser.sanitizeAvatarUrl(avatarUrl) }
    val bmp by produceState<ImageBitmap?>(initialValue = safeAvatar?.let { FeedRemoteImages.cached("$it|160") }, key1 = safeAvatar) {
        value = if (safeAvatar != null) FeedRemoteImages.load(safeAvatar, model.api, maxDim = 160) else null
    }

    val dark = Theme.dark
    val (fg, bg, border) = when (gender?.uppercase()) {
        "M" -> if (dark) {
            Triple(Color(0xFF7CC0FF), Color(0x333B82F6), Color(0x5760A5FA))
        } else {
            Triple(Color(0xFF1D6FD6), Color(0xFFE6F1FE), Color(0xFFBFD9FB))
        }
        "F" -> if (dark) {
            Triple(Color(0xFFF9A8C6), Color(0x33EC4899), Color(0x57F472B6))
        } else {
            Triple(Color(0xFFD63B73), Color(0xFFFDEAF1), Color(0xFFF8C2D6))
        }
        else -> {
            val palette = if (dark) AVATAR_SEED_PALETTE_DARK else AVATAR_SEED_PALETTE_LIGHT
            val hash = (seed ?: name ?: "feed").lowercase().hashCode()
            val (f, b) = palette[(hash and 0x7FFFFFFF) % palette.size]
            Triple(f, b, f.copy(alpha = 0.28f))
        }
    }

    val bitmap = bmp
    if (bitmap != null) {
        Image(
            bitmap = bitmap,
            contentDescription = name ?: "Author avatar",
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .size(size)
                .clip(CircleShape)
                .border(1.dp, border, CircleShape),
        )
    } else {
        Box(
            modifier = Modifier
                .size(size)
                .clip(CircleShape)
                .background(bg)
                .border(1.dp, border, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = FeedDisplay.feedAvatarInitial(name),
                color = fg,
                fontSize = (size.value * 0.42f).sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
            )
        }
    }
}

/** Quiet 1-line collapsed row for soft-muted feed posts (`mutedKeywords` / `mutedAuthors`). */
@Composable
fun FeedMuffledRow(
    reason: String,
    onPeek: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(reason, Modifier.weight(1f), fontSize = 12.5.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(
            "Show",
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
            color = Theme.accent,
            modifier = Modifier.clickable(onClick = onPeek).padding(horizontal = 4.dp, vertical = 2.dp),
        )
    }
}

/**
 * Compact 2-column Threads-style Feed Space card (matching Web `FeedNewsroom.tsx` & stream cards):
 * - Avatar + unread dot on left; `who › Board › Category` clickable breadcrumbs, relative time, unified `⋯` menu on right
 * - Title (PTT `[分類]` extracted into breadcrumb), multi-line excerpt, thumbnail preview strip, Dcard `#topic` chips
 * - Accurate stats row (PTT push badge + comments; Dcard likes/comments/saved/紫爆 impressions)
 * - Single tap opens Full-Page Feed Post Detail.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedPostCard(
    card: Card,
    vault: Vault?,
    isRead: Boolean,
    calmMode: Boolean,
    liveCommentCount: Int?,
    onOpen: () -> Unit,
    onFilterSource: (String) -> Unit,
    onFilterCategory: (String) -> Unit,
    onFilterTopic: (String) -> Unit,
) {
    val feed = card.feed ?: return
    val model = LocalModel.current
    val context = LocalContext.current
    val uriHandler = LocalUriHandler.current
    val header = remember(feed, vault?.name, card.title) {
        FeedDisplay.formatFeedHeader(feed, currentSpaceName = vault?.name, title = card.title)
    }
    val (_, parsedTitle) = remember(feed, card.title) { FeedDisplay.parseFeedTitle(feed, card.title) }
    val displayTitle = parsedTitle.ifBlank { card.displayTitle }
    val excerpt = remember(card.id, card.updatedAt, feed.images, feed.platform) {
        FeedDisplay.feedPreviewExcerpt(card.content, feed.images, maxChars = 240, platform = feed.platform)
    }
    val relTime = remember(card.createdAt) { FeedDisplay.formatRelativeFeedTime(card.createdAt) }
    val commentCount = FeedDisplay.effectiveFeedCommentCount(card, liveCommentCount)
    val archivedSet = remember(feed.archivedImages) { feed.archivedImages.mapNotNull(FeedDisplay::feedImageDedupeKey).toSet() }
    val previewImages = remember(feed.images, archivedSet) {
        val seen = LinkedHashSet<String>()
        feed.images.mapNotNull { raw ->
            val resolved = FeedDisplay.resolveInlineImageUrl(raw) ?: return@mapNotNull null
            val k = FeedDisplay.feedImageDedupeKey(resolved) ?: resolved
            if (k in archivedSet || !seen.add(k)) null else resolved
        }.take(3)
    }

    var menuOpen by remember(card.id) { mutableStateOf(false) }
    val canManage = model.canManage(card) && !card.deleted
    val canPin = model.canPin(card)
    val canMuteAuthor = !model.viewOnly && vault != null && vault.isAdmin && vault.isFeedSpace && !vault.isEncrypted &&
        !FeedDisplay.isGenericAnonymousAuthor(feed.author)
    val allowImageProxy = !model.viewOnly && vault != null && !vault.isEncrypted && !vault.isWithheld
    val safeUrl = PttFeeds.safeHttpUrl(feed.url)

    val cardBg = if (isRead) Theme.surface.copy(alpha = 0.72f) else Theme.surface
    val titleColor = if (isRead) Theme.muted else Theme.text

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(cardBg)
            .border(1.dp, Theme.line, RoundedCornerShape(14.dp))
            .clickable(onClick = onOpen)
            .padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            // Left column: Avatar + unread dot
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.padding(top = 2.dp),
            ) {
                FeedAvatar(
                    name = header.primary,
                    gender = feed.dcardAuthorGender,
                    avatarUrl = feed.dcardAuthorAvatar,
                    seed = feed.author ?: header.sourceLabel,
                    size = 34.dp,
                )
                if (!isRead && !calmMode) {
                    Box(
                        Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(Theme.accent),
                    )
                }
            }

            // Right column: Breadcrumb header + content + footer stats
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    FlowRow(
                        modifier = Modifier.weight(1f),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = header.primary,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = if (header.primaryIsSource) {
                                Modifier.clickable { onFilterSource(header.sourceLabel) }
                            } else Modifier,
                        )
                        header.destination?.let { dest ->
                            Text("›", fontSize = 12.sp, color = Theme.muted)
                            Text(
                                text = dest,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.Medium,
                                color = Theme.accent,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.clickable { onFilterSource(header.sourceLabel) },
                            )
                        }
                        header.category?.let { cat ->
                            Text("›", fontSize = 12.sp, color = Theme.muted)
                            Text(
                                text = cat,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                color = Theme.accent,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(Theme.accentSoft)
                                    .clickable { onFilterCategory(cat) }
                                    .padding(horizontal = 5.dp, vertical = 1.dp),
                            )
                        }
                        if (relTime.label.isNotEmpty()) {
                            Text("· ${relTime.label}", fontSize = 12.sp, color = Theme.muted)
                        }
                        if (card.pinnedAt != null) {
                            Icon(Icons.Outlined.PushPin, "Pinned", Modifier.size(12.dp), tint = Theme.accent)
                        }
                    }

                    // Unified ⋯ overflow menu
                    Box {
                        IconButton(
                            onClick = { menuOpen = true },
                            modifier = Modifier.size(28.dp),
                        ) {
                            Icon(Icons.Outlined.MoreHoriz, "Post actions", Modifier.size(18.dp), tint = Theme.muted)
                        }
                        DropdownMenu(
                            expanded = menuOpen,
                            onDismissRequest = { menuOpen = false },
                            containerColor = Theme.raised,
                        ) {
                            DropdownMenuItem(
                                text = { Text("Open post") },
                                leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Comment, null, Modifier.size(18.dp)) },
                                onClick = { menuOpen = false; onOpen() },
                            )
                            if (safeUrl != null) {
                                DropdownMenuItem(
                                    text = { Text("Open original ↗") },
                                    leadingIcon = { Icon(Icons.AutoMirrored.Outlined.OpenInNew, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; runCatching { uriHandler.openUri(safeUrl) } },
                                )
                            }
                            if (canPin) {
                                DropdownMenuItem(
                                    text = { Text(if (card.pinnedAt != null) "Unpin" else "Pin") },
                                    leadingIcon = { Icon(Icons.Outlined.PushPin, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; model.togglePin(card, card.pinnedAt == null) },
                                )
                            }
                            DropdownMenuItem(
                                text = { Text("Copy text") },
                                leadingIcon = { Icon(Icons.Outlined.ContentCopy, null, Modifier.size(18.dp)) },
                                onClick = {
                                    menuOpen = false
                                    val body = buildString {
                                        if (card.title.isNotBlank()) appendLine(card.title)
                                        val txt = Doc.plainText(card.content)
                                        if (txt.isNotBlank()) appendLine(txt)
                                        safeUrl?.let { append(it) }
                                    }.trim()
                                    val cm = context.getSystemService(ClipboardManager::class.java)
                                    cm?.setPrimaryClip(ClipData.newPlainText("Post", body))
                                    model.say("Copied")
                                },
                            )
                            DropdownMenuItem(
                                text = { Text("Edit entry") },
                                leadingIcon = { Icon(Icons.Outlined.Edit, null, Modifier.size(18.dp)) },
                                onClick = { menuOpen = false; model.openEntry = card.id },
                            )
                            if (canManage) {
                                DropdownMenuItem(
                                    text = { Text("Tags") },
                                    leadingIcon = { Icon(Icons.Outlined.Label, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; model.panel = EntryPanel.Tags(card.id) },
                                )
                                DropdownMenuItem(
                                    text = { Text("Share") },
                                    leadingIcon = { Icon(Icons.Outlined.Share, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; model.panel = EntryPanel.Share(card.id) },
                                )
                            }
                            if (canMuteAuthor && vault != null) {
                                val rawAuthor = if (feed.platform.equals("ptt", ignoreCase = true)) {
                                    PttFeeds.extractAuthorId(feed.author).ifEmpty { feed.author.orEmpty() }
                                } else feed.author.orEmpty().trimStart('@')
                                if (rawAuthor.isNotBlank()) {
                                    DropdownMenuItem(
                                        text = { Text("Mute $rawAuthor") },
                                        leadingIcon = { Icon(Icons.Outlined.Block, null, Modifier.size(18.dp)) },
                                        onClick = {
                                            menuOpen = false
                                            val targetVaultId = vault.id
                                            model.scope.launch {
                                                val fresh = model.vault(targetVaultId) ?: return@launch
                                                val curChat = fresh.chat ?: VaultChatSettings()
                                                val curFeed = curChat.feed ?: SpaceFeedSettings(enabled = true)
                                                val nextAuthors = SpaceFeedSettings.normalizeMuteList(
                                                    curFeed.mutedAuthors.orEmpty() + rawAuthor,
                                                    stripLeadingAt = true,
                                                )
                                                val nextChat = curChat.copy(feed = curFeed.copy(enabled = true, mutedAuthors = nextAuthors)).normalized()
                                                try {
                                                    VaultEncryption(model).save(fresh, VaultChanges(chat = nextChat))
                                                    model.say("Muted $rawAuthor")
                                                } catch (e: CancellationException) {
                                                    throw e
                                                } catch (_: Exception) {
                                                    model.say("Couldn't mute $rawAuthor.")
                                                }
                                            }
                                        },
                                    )
                                }
                            }
                            if (canManage) {
                                HorizontalDivider(color = Theme.line)
                                DropdownMenuItem(
                                    text = { Text(if (card.archived) "Unarchive" else "Archive") },
                                    leadingIcon = { Icon(Icons.Outlined.Archive, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; model.archive(listOf(card.id), !card.archived) },
                                )
                                DropdownMenuItem(
                                    text = { Text("Move to Trash", color = Theme.alert) },
                                    leadingIcon = { Icon(Icons.Outlined.Delete, null, Modifier.size(18.dp), tint = Theme.alert) },
                                    onClick = { menuOpen = false; model.trash(listOf(card.id)) },
                                )
                            }
                        }
                    }
                }

                // Title
                if (displayTitle.isNotBlank()) {
                    Text(
                        text = displayTitle,
                        fontSize = 15.sp,
                        lineHeight = 20.sp,
                        fontWeight = if (isRead) FontWeight.Medium else FontWeight.SemiBold,
                        color = titleColor,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                // Multi-line excerpt
                if (excerpt.isNotBlank() && excerpt != displayTitle) {
                    Text(
                        text = excerpt,
                        fontSize = 13.5.sp,
                        lineHeight = 19.sp,
                        color = Theme.muted,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                // Compact preview thumbnails
                if (previewImages.isNotEmpty()) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        for (imgUrl in previewImages) {
                            FeedRemoteImage(
                                url = imgUrl,
                                contentDescription = "Post image",
                                modifier = Modifier
                                    .weight(1f)
                                    .height(if (previewImages.size == 1) 150.dp else 96.dp),
                                allowProxy = allowImageProxy,
                                maxDim = 480,
                                showBrokenLink = false,
                                onClick = onOpen,
                            )
                        }
                    }
                }

                // Dcard clickable #topic chips
                if (feed.dcardTopics.isNotEmpty()) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        for (topic in feed.dcardTopics.take(5)) {
                            Text(
                                text = "#$topic",
                                fontSize = 11.5.sp,
                                color = Theme.accent,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(Theme.accentSoft)
                                    .clickable { onFilterTopic(topic) }
                                    .padding(horizontal = 7.dp, vertical = 2.dp),
                            )
                        }
                    }
                }

                // Footer stats row (PTT push + comments, or Dcard likes/comments/saved/紫爆 impressions)
                FeedStatsStrip(card = card, commentCount = commentCount)
            }
        }
    }
}

/** Shared stats row for Feed cards & Post Detail headers (PTT push score / Dcard likes, comments, saved, 紫爆 impressions). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedStatsStrip(
    card: Card,
    commentCount: Int?,
    modifier: Modifier = Modifier,
) {
    val feed = card.feed ?: return
    val isPtt = feed.platform.equals("ptt", ignoreCase = true)
    val isDcard = feed.isDcardArticle
    val impressions = remember(feed.dcardImpressions, feed.dcardImpressionLabel) {
        DcardParser.formatImpressionsDisplay(feed.dcardImpressions, feed.dcardImpressionLabel)
    }
    val hasAny = (isPtt && (!feed.pttPushLabel.isNullOrBlank() || (feed.pttPushScore ?: 0) != 0)) ||
        (commentCount != null && commentCount > 0) ||
        (isDcard && ((feed.dcardLikeCount ?: 0) > 0 || (feed.dcardCollectionCount ?: 0) > 0 || impressions != null))
    if (!hasAny) return

    FlowRow(
        modifier = modifier.padding(top = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        if (isPtt) {
            PttPushBadge(feed.pttPushLabel, feed.pttPushScore)
        }
        if (isDcard && (feed.dcardLikeCount ?: 0) > 0) {
            val likeColor = when (DcardParser.likeTone(feed.dcardLikeCount)) {
                PttPushTone.BOOM -> Theme.alert
                PttPushTone.HOT -> Color(0xFFD97706)
                PttPushTone.WARM -> Theme.accent
                else -> Theme.muted
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                Icon(Icons.Outlined.FavoriteBorder, "Likes", Modifier.size(14.dp), tint = likeColor)
                Text(
                    DcardParser.formatCountLabel(feed.dcardLikeCount),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = likeColor,
                )
            }
        }
        if (commentCount != null && commentCount > 0) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                Icon(Icons.AutoMirrored.Outlined.Comment, "Comments", Modifier.size(13.5.dp), tint = Theme.muted)
                Text(
                    if (isDcard) DcardParser.formatCountLabel(commentCount) else commentCount.toString(),
                    fontSize = 12.sp,
                    color = Theme.muted,
                )
            }
        }
        if (isDcard && (feed.dcardCollectionCount ?: 0) > 0) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                Icon(Icons.Outlined.BookmarkBorder, "Saved", Modifier.size(14.dp), tint = Theme.muted)
                Text(DcardParser.formatCountLabel(feed.dcardCollectionCount), fontSize = 12.sp, color = Theme.muted)
            }
        }
        if (impressions != null) {
            val viralColor = if (Theme.dark) Color(0xFFC4B5FD) else Color(0xFF7C3AED)
            val color = if (impressions.isViral) viralColor else Theme.muted
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
                modifier = if (impressions.isViral) {
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(viralColor.copy(alpha = 0.14f))
                        .padding(horizontal = 6.dp, vertical = 1.dp)
                } else Modifier,
            ) {
                Icon(Icons.Outlined.Visibility, impressions.full, Modifier.size(13.5.dp), tint = color)
                Text(
                    if (impressions.isViral) "紫爆 ${impressions.compact}" else impressions.compact,
                    fontSize = 12.sp,
                    fontWeight = if (impressions.isViral) FontWeight.SemiBold else FontWeight.Normal,
                    color = color,
                )
            }
        }
    }
}
