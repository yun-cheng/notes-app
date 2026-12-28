package dev.notesapp.app

import android.content.ClipData
import android.content.ClipboardManager
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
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
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Comment
import androidx.compose.material.icons.automirrored.outlined.Forward
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.filled.Bookmark
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Block
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.Female
import androidx.compose.material.icons.outlined.FilterList
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.Label
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Male
import androidx.compose.material.icons.outlined.MarkEmailRead
import androidx.compose.material.icons.outlined.MarkEmailUnread
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.PeopleOutline
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.StarOutline
import androidx.compose.material.icons.outlined.SwapVert
import androidx.compose.material.icons.outlined.Tag
import androidx.compose.material.icons.outlined.ThumbDown
import androidx.compose.material.icons.outlined.ThumbUp
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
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
import dev.notesapp.core.EntryReminders
import dev.notesapp.core.FeedCardAi
import dev.notesapp.core.FeedDisplay
import dev.notesapp.core.FeedDigest
import dev.notesapp.core.FeedNewsroomMode
import dev.notesapp.core.RankedFeedItem
import dev.notesapp.core.FeedPostMedia
import dev.notesapp.core.FeedReadFilter
import dev.notesapp.core.FeedTimeRange
import dev.notesapp.core.ForwardEntry
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.PttPushTone
import dev.notesapp.core.ServerApi
import dev.notesapp.core.ShortMediaLink
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.get
import dev.notesapp.core.str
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
    val sourceKey: String? = null,
) {
    enum class Kind { SOURCE, CATEGORY, TOPIC }

    fun matches(card: Card, currentSpaceName: String?, aiLabels: List<String> = emptyList()): Boolean {
        val feed = card.feed ?: return false
        return when (kind) {
            Kind.SOURCE -> FeedDisplay.formatFeedSourceLabel(feed).equals(value, ignoreCase = true)
            Kind.CATEGORY -> FeedDisplay.parseFeedTitle(feed, card.title).first?.equals(value, ignoreCase = true) == true
            Kind.TOPIC -> {
                val targetKey = dev.notesapp.core.FeedDigest.feedLabelKey(value)
                feed.dcardTopics.any {
                    it.equals(value, ignoreCase = true) ||
                        (targetKey.isNotEmpty() && dev.notesapp.core.FeedDigest.feedLabelKey(it) == targetKey)
                } || aiLabels.any {
                    it.equals(value, ignoreCase = true) ||
                        (targetKey.isNotEmpty() && dev.notesapp.core.FeedDigest.feedLabelKey(it) == targetKey)
                }
            }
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
            if (dev.notesapp.core.ShortMediaLink.isDestructiveUrl(current)) return null to DirectFetchResult.BLOCKED_PRIVATE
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
        if (dev.notesapp.core.ShortMediaLink.isDestructiveUrl(rawUrl)) return null
        val normalized = FeedDisplay.normalizeDcardMegapxImageUrl(rawUrl) ?: PttFeeds.safeHttpUrl(rawUrl) ?: return null
        if (dev.notesapp.core.ShortMediaLink.isDestructiveUrl(normalized)) return null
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
    isSticker: Boolean = false,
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
        val frameMod = if (isSticker) {
            modifier.then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
        } else {
            modifier
                .clip(RoundedCornerShape(8.dp))
                .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
        }
        Image(
            bitmap = bitmap,
            contentDescription = contentDescription,
            contentScale = if (isSticker) ContentScale.Fit else contentScale,
            modifier = frameMod,
        )
    } else if (!resolved) {
        if (isSticker) {
            Box(modifier)
        } else {
            Box(
                modifier
                    .clip(RoundedCornerShape(8.dp))
                    .background(Theme.sunken)
                    .border(1.dp, Theme.line, RoundedCornerShape(8.dp)),
            )
        }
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
 * - Always renders the gender/seed-colored circle underlay behind the image until loaded (zero broken-image flash).
 * - Uses M (blue) / F (pink) gender tints when `gender` is `"M"` or `"F"`, else deterministic palette color.
 * - E2EE-safe: image proxy fallback (`allowProxy` / `proxyOnError`) is opt-in and defaults to `false`.
 */
@Composable
fun FeedAvatar(
    name: String?,
    gender: String? = null,
    avatarUrl: String? = null,
    seed: String? = null,
    size: Dp = 36.dp,
    allowProxy: Boolean = false,
    proxyOnError: Boolean = false,
) {
    val model = LocalModel.current
    val safeAvatar = remember(avatarUrl) { DcardParser.sanitizeAvatarUrl(avatarUrl) }
    val effectiveProxy = allowProxy && proxyOnError
    val bmp by produceState<ImageBitmap?>(
        initialValue = safeAvatar?.let { FeedRemoteImages.cached("$it|160") },
        key1 = safeAvatar,
        key2 = allowProxy,
        key3 = effectiveProxy,
    ) {
        value = if (safeAvatar != null) {
            FeedRemoteImages.load(
                rawUrl = safeAvatar,
                api = model.api,
                proxyOnError = effectiveProxy,
                allowProxy = allowProxy,
                maxDim = 160,
            )
        } else null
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

    // Underlay stays mounted behind the photo so slow/broken remote avatars never flash a broken frame.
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
        val bitmap = bmp
        if (bitmap != null) {
            Image(
                bitmap = bitmap,
                contentDescription = name ?: "Author avatar",
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

enum class FeedGenderFilter(val label: String) {
    ALL("All genders"),
    MALE("Male (藍頭)"),
    FEMALE("Female (粉頭)"),
    OTHER("Other / Unspecified"),
}

/** How read posts and saved ones are sorted: by when they were read or saved, the latest first, or by rank. */
enum class FeedReadSort { TIME, RANK }

/** How Latest, in one space, orders its posts. */
enum class FeedLatestSort(val label: String) { NEWEST("Newest"), HOT("Hot"), OLDEST("Oldest") }

/** Likes a post (1), shows its like less (-1) or takes either back (0), and says so. */
fun voteOnFeedPost(model: AppModel, card: Card, vault: Vault?, next: Int, sayTakenBack: Boolean) {
    val accId = model.accountId
    val api = model.api
    val viewOnly = model.viewOnly
    val was = FeedInteractionsStore.voteOf(accId, card.id)
    model.scope.launch {
        if (model.accountId != accId) return@launch
        val res = FeedInteractionsStore.setVote(accId, card, vault, viewOnly, next, api)
        if (model.accountId != accId) return@launch
        val error = res.exceptionOrNull()
        when {
            error != null -> model.say(PttFeeds.friendlyError(error, "Could not save feedback."))
            next == 1 -> model.say("Liked · boosts similar topics & author")
            next == -1 -> model.say("Dialed down similar topics & author")
            sayTakenBack -> model.say(if (was == -1) "No longer shown less" else "Removed like")
        }
    }
}

data class FeedBoardOption(
    val sourceKey: String,
    val label: String,
    val sensitive: Boolean = false,
)

data class FeedTopicOption(
    val key: String,
    val label: String,
    val count: Int = 0,
)

/**
 * Compact Feed Space filter bar matching Web Desktop (`FeedNewsroom.tsx`):
 * - `For You` / `Latest` mode toggle
 * - Board/source dropdown (appends `" · Sensitive"` to sensitive boards)
 * - Read status dropdown (`Unread` [default] / `Read` / `All posts`)
 * - Time range dropdown (`All time`, `Last 1h`, `Last 3h`, `Last 6h`, `Last 12h`, `Last 24h`, `Last 3 days`, `Last 7 days`)
 * - Topic dropdown (top trending labels & Dcard `#topics`)
 * - Compact Gender filter icon chip (`All`/`M`/`F` icons, text only for `Other`)
 * - `Read time` / `Rank` while showing read posts, `Saved time` / `Rank` while showing saved ones
 * - `Pinned` toggle chip (when pinned posts exist or active)
 * - `Saved` bookmark filter toggle (distinct from Save to Space)
 * - `Sensitive` opt-in filter toggle (plain label without count; hidden when filtering directly into a sensitive board)
 * - `Clear all` when narrowed
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedSpaceFilterBar(
    feedMode: FeedNewsroomMode,
    onModeChange: (FeedNewsroomMode) -> Unit,
    canOpenBriefing: Boolean = false,
    boards: List<FeedBoardOption>,
    selectedSourceKey: String?,
    onSelectSource: (String?) -> Unit,
    readFilter: FeedReadFilter = FeedReadFilter.UNREAD,
    onReadFilterChange: ((FeedReadFilter) -> Unit)? = null,
    timeRange: FeedTimeRange = FeedTimeRange.ALL,
    onTimeRangeChange: ((FeedTimeRange) -> Unit)? = null,
    topics: List<FeedTopicOption> = emptyList(),
    selectedTopic: String? = null,
    onSelectTopic: ((String?) -> Unit)? = null,
    showGenderFilter: Boolean,
    genderFilter: FeedGenderFilter,
    onGenderChange: (FeedGenderFilter) -> Unit,
    showPinnedChip: Boolean = false,
    pinnedOnly: Boolean = false,
    onTogglePinned: (() -> Unit)? = null,
    showSavedChip: Boolean,
    savedOnly: Boolean,
    onToggleSaved: () -> Unit,
    readSort: FeedReadSort = FeedReadSort.TIME,
    onReadSortChange: ((FeedReadSort) -> Unit)? = null,
    latestSort: FeedLatestSort = FeedLatestSort.NEWEST,
    /** Null where Latest has only one order. */
    onLatestSortChange: ((FeedLatestSort) -> Unit)? = null,
    showSensitiveChip: Boolean,
    showSensitive: Boolean,
    onToggleSensitive: () -> Unit,
    onClearAll: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    var boardMenuOpen by remember { mutableStateOf(false) }
    var readMenuOpen by remember { mutableStateOf(false) }
    var timeMenuOpen by remember { mutableStateOf(false) }
    var topicMenuOpen by remember { mutableStateOf(false) }
    var genderMenuOpen by remember { mutableStateOf(false) }

    val hasNonDefaultFilter = selectedSourceKey != null ||
        readFilter != FeedReadFilter.UNREAD ||
        timeRange != FeedTimeRange.ALL ||
        selectedTopic != null ||
        genderFilter != FeedGenderFilter.ALL ||
        pinnedOnly ||
        savedOnly ||
        showSensitive

    FlowRow(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        FeedViewChip(feedMode, canOpenBriefing, onModeChange)

        // Board / source selector
        if (boards.size >= 2 || selectedSourceKey != null || boards.any { it.sensitive }) {
            val activeBoard = boards.firstOrNull { it.sourceKey == selectedSourceKey }
            val boardLabel = activeBoard?.label ?: selectedSourceKey?.let { dev.notesapp.core.FeedDigest.formatSourceKeyLabel(it) } ?: "Source"
            Box {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(if (selectedSourceKey != null) Theme.accentSoft else Theme.sunken)
                        .border(1.dp, if (selectedSourceKey != null) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                        .clickable { boardMenuOpen = true }
                        .padding(horizontal = 9.dp, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        Icons.Outlined.FilterList,
                        contentDescription = null,
                        modifier = Modifier.size(13.dp),
                        tint = if (selectedSourceKey != null) Theme.accent else Theme.muted,
                    )
                    Text(
                        text = boardLabel,
                        fontSize = 12.sp,
                        fontWeight = if (selectedSourceKey != null) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (selectedSourceKey != null) Theme.accent else Theme.text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                DropdownMenu(
                    expanded = boardMenuOpen,
                    onDismissRequest = { boardMenuOpen = false },
                    containerColor = Theme.raised,
                ) {
                    DropdownMenuItem(
                        text = {
                            Text(
                                "All sources",
                                fontWeight = if (selectedSourceKey == null) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (selectedSourceKey == null) Theme.accent else Theme.text,
                            )
                        },
                        onClick = { boardMenuOpen = false; onSelectSource(null) },
                    )
                    for (b in boards) {
                        val selected = b.sourceKey == selectedSourceKey
                        DropdownMenuItem(
                            text = {
                                Text(
                                    if (b.sensitive) "${b.label} · Sensitive" else b.label,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (selected) Theme.accent else Theme.text,
                                )
                            },
                            onClick = { boardMenuOpen = false; onSelectSource(b.sourceKey) },
                        )
                    }
                }
            }
        }

        // Read status selector (`Unread` default / `Read` / `All posts`)
        if (onReadFilterChange != null) {
            val active = readFilter != FeedReadFilter.UNREAD
            Box {
                Row(
                    modifier = Modifier
                        .semantics { contentDescription = "Filter by read status: ${readFilter.label}" }
                        .clip(RoundedCornerShape(999.dp))
                        .background(if (active) Theme.accentSoft else Theme.sunken)
                        .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                        .clickable { readMenuOpen = true }
                        .padding(horizontal = 9.dp, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = readFilter.label,
                        fontSize = 12.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (active) Theme.accent else Theme.text,
                        maxLines = 1,
                    )
                    Icon(
                        Icons.Outlined.KeyboardArrowDown,
                        contentDescription = null,
                        modifier = Modifier.size(13.dp),
                        tint = if (active) Theme.accent else Theme.muted,
                    )
                }
                DropdownMenu(
                    expanded = readMenuOpen,
                    onDismissRequest = { readMenuOpen = false },
                    containerColor = Theme.raised,
                ) {
                    for (opt in FeedReadFilter.entries) {
                        val selected = opt == readFilter
                        DropdownMenuItem(
                            text = {
                                Text(
                                    opt.label,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (selected) Theme.accent else Theme.text,
                                )
                            },
                            onClick = { readMenuOpen = false; onReadFilterChange(opt) },
                        )
                    }
                }
            }
        }

        // Time range selector (`All time`, `Last 1h`..`Last 12h`, `Last 24h`, `Last 3 days`, `Last 7 days`)
        if (onTimeRangeChange != null) {
            val active = timeRange != FeedTimeRange.ALL
            Box {
                Row(
                    modifier = Modifier
                        .semantics { contentDescription = "Filter by time: ${timeRange.label}" }
                        .clip(RoundedCornerShape(999.dp))
                        .background(if (active) Theme.accentSoft else Theme.sunken)
                        .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                        .clickable { timeMenuOpen = true }
                        .padding(horizontal = 9.dp, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        Icons.Outlined.Schedule,
                        contentDescription = null,
                        modifier = Modifier.size(13.dp),
                        tint = if (active) Theme.accent else Theme.muted,
                    )
                    Text(
                        text = timeRange.shortLabel,
                        fontSize = 12.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (active) Theme.accent else Theme.text,
                        maxLines = 1,
                    )
                }
                DropdownMenu(
                    expanded = timeMenuOpen,
                    onDismissRequest = { timeMenuOpen = false },
                    containerColor = Theme.raised,
                ) {
                    for (opt in FeedTimeRange.entries) {
                        val selected = opt == timeRange
                        DropdownMenuItem(
                            text = {
                                Text(
                                    opt.label,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (selected) Theme.accent else Theme.text,
                                )
                            },
                            onClick = { timeMenuOpen = false; onTimeRangeChange(opt) },
                        )
                    }
                }
            }
        }

        // Topic dropdown selector
        if (onSelectTopic != null && (topics.isNotEmpty() || selectedTopic != null)) {
            val active = selectedTopic != null
            val topicLabel = selectedTopic?.let { "#$it" } ?: "Topic"
            Box {
                Row(
                    modifier = Modifier
                        .semantics { contentDescription = "Filter by topic: $topicLabel" }
                        .clip(RoundedCornerShape(999.dp))
                        .background(if (active) Theme.accentSoft else Theme.sunken)
                        .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                        .clickable { topicMenuOpen = true }
                        .padding(horizontal = 9.dp, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        Icons.Outlined.Tag,
                        contentDescription = null,
                        modifier = Modifier.size(13.dp),
                        tint = if (active) Theme.accent else Theme.muted,
                    )
                    Text(
                        text = topicLabel,
                        fontSize = 12.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (active) Theme.accent else Theme.text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                DropdownMenu(
                    expanded = topicMenuOpen,
                    onDismissRequest = { topicMenuOpen = false },
                    containerColor = Theme.raised,
                ) {
                    DropdownMenuItem(
                        text = {
                            Text(
                                "All topics",
                                fontWeight = if (selectedTopic == null) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (selectedTopic == null) Theme.accent else Theme.text,
                            )
                        },
                        onClick = { topicMenuOpen = false; onSelectTopic(null) },
                    )
                    for (t in topics) {
                        val selected = selectedTopic != null && selectedTopic.equals(t.label, ignoreCase = true)
                        DropdownMenuItem(
                            text = {
                                Text(
                                    if (t.count > 0) "#${t.label} (${t.count})" else "#${t.label}",
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (selected) Theme.accent else Theme.text,
                                )
                            },
                            onClick = { topicMenuOpen = false; onSelectTopic(t.label) },
                        )
                    }
                }
            }
        }

        // Compact Gender filter icon chip (`All`/`F`/`M` icons, text only for `Other`)
        if (showGenderFilter) {
            val active = genderFilter != FeedGenderFilter.ALL
            val desc = "Filter by author gender: ${genderFilter.label}"
            Box {
                Row(
                    modifier = Modifier
                        .semantics { contentDescription = desc }
                        .clip(RoundedCornerShape(999.dp))
                        .background(if (active) Theme.accentSoft else Theme.sunken)
                        .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                        .clickable { genderMenuOpen = true }
                        .padding(horizontal = 8.dp, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    when (genderFilter) {
                        FeedGenderFilter.FEMALE -> Icon(
                            Icons.Outlined.Female,
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                            tint = Color(0xFFD63B73),
                        )
                        FeedGenderFilter.MALE -> Icon(
                            Icons.Outlined.Male,
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                            tint = Color(0xFF1D6FD6),
                        )
                        FeedGenderFilter.ALL -> Icon(
                            Icons.Outlined.PeopleOutline,
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                            tint = Theme.muted,
                        )
                        FeedGenderFilter.OTHER -> Text(
                            text = "Other",
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.accent,
                        )
                    }
                }
                DropdownMenu(
                    expanded = genderMenuOpen,
                    onDismissRequest = { genderMenuOpen = false },
                    containerColor = Theme.raised,
                ) {
                    for (opt in FeedGenderFilter.entries) {
                        DropdownMenuItem(
                            text = {
                                Text(
                                    opt.label,
                                    fontWeight = if (genderFilter == opt) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (genderFilter == opt) Theme.accent else Theme.text,
                                )
                            },
                            onClick = { genderMenuOpen = false; onGenderChange(opt) },
                        )
                    }
                }
            }
        }

        // Pinned posts filter toggle
        if (showPinnedChip && onTogglePinned != null) {
            Row(
                modifier = Modifier
                    .semantics { contentDescription = "Filter pinned posts" }
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (pinnedOnly) Theme.accentSoft else Theme.sunken)
                    .border(1.dp, if (pinnedOnly) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                    .clickable(role = Role.Switch, onClick = onTogglePinned)
                    .padding(horizontal = 9.dp, vertical = 5.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    Icons.Outlined.PushPin,
                    contentDescription = null,
                    modifier = Modifier.size(13.dp),
                    tint = if (pinnedOnly) Theme.accent else Theme.muted,
                )
                Text(
                    text = "Pinned",
                    fontSize = 12.sp,
                    fontWeight = if (pinnedOnly) FontWeight.SemiBold else FontWeight.Medium,
                    color = if (pinnedOnly) Theme.accent else Theme.text,
                )
            }
        }

        // Saved bookmark filter toggle
        if (showSavedChip) {
            Row(
                modifier = Modifier
                    .semantics { contentDescription = "Filter saved posts" }
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (savedOnly) Theme.accentSoft else Theme.sunken)
                    .border(1.dp, if (savedOnly) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                    .clickable(role = Role.Switch, onClick = onToggleSaved)
                    .padding(horizontal = 9.dp, vertical = 5.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    if (savedOnly) Icons.Filled.Bookmark else Icons.Outlined.BookmarkBorder,
                    contentDescription = null,
                    modifier = Modifier.size(13.5.dp),
                    tint = if (savedOnly) Theme.accent else Theme.muted,
                )
                Text(
                    text = "Saved",
                    fontSize = 12.sp,
                    fontWeight = if (savedOnly) FontWeight.SemiBold else FontWeight.Medium,
                    color = if (savedOnly) Theme.accent else Theme.text,
                )
            }
        }

        // Sensitive opt-in filter toggle (plain "Sensitive" label, never shows hidden count)
        if (showSensitiveChip) {
            Row(
                modifier = Modifier
                    .semantics { contentDescription = "Toggle sensitive posts" }
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (showSensitive) Theme.alert.copy(alpha = 0.14f) else Theme.sunken)
                    .border(1.dp, if (showSensitive) Theme.alert.copy(alpha = 0.55f) else Theme.line, RoundedCornerShape(999.dp))
                    .clickable(role = Role.Switch, onClick = onToggleSensitive)
                    .padding(horizontal = 9.dp, vertical = 5.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    if (showSensitive) Icons.Outlined.Visibility else Icons.Outlined.VisibilityOff,
                    contentDescription = null,
                    modifier = Modifier.size(13.5.dp),
                    tint = if (showSensitive) Theme.alert else Theme.muted,
                )
                Text(
                    text = "Sensitive",
                    fontSize = 12.sp,
                    fontWeight = if (showSensitive) FontWeight.SemiBold else FontWeight.Medium,
                    color = if (showSensitive) Theme.alert else Theme.text,
                )
            }
        }

        if (onReadSortChange != null && (savedOnly || readFilter == FeedReadFilter.READ)) {
            fun label(sort: FeedReadSort) = when {
                sort == FeedReadSort.RANK -> "Rank"
                savedOnly -> "Saved time"
                else -> "Read time"
            }
            FeedSortChip(if (savedOnly) "Sort saved posts" else "Sort read posts", FeedReadSort.entries, readSort, ::label, onReadSortChange)
        } else if (onLatestSortChange != null) {
            FeedSortChip("Sort posts", FeedLatestSort.entries, latestSort, FeedLatestSort::label, onLatestSortChange)
        }

        if (hasNonDefaultFilter && onClearAll != null) {
            Text(
                text = "Clear all",
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = Theme.accent,
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .clickable(onClick = onClearAll)
                    .padding(horizontal = 6.dp, vertical = 4.dp),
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
    aiSummary: FeedCardAi? = null,
    allowAiExpand: Boolean = false,
    onExpandSummary: (() -> Unit)? = null,
    onOpenComments: () -> Unit = onOpen,
    /** Its score and why, in the views that rank. */
    ranked: RankedFeedItem? = null,
    place: FeedCardPlace = FeedCardPlace.ALONE,
    /** Starts picking posts, from this one. Only in Latest. */
    onSelect: (() -> Unit)? = null,
    /** Whether taking back a like, or a Less like this, says so: in Latest, where nothing else shows it. */
    sayTakenBack: Boolean = false,
) {
    val feed = card.feed ?: return
    val model = LocalModel.current
    val interactRev = FeedInteractionsStore.version
    val canVote = FeedInteractionsStore.canInteractWithFeedCard(card, model.vault(card.vaultId), model.viewOnly)
    val vote = remember(interactRev, model.accountId, card.id, canVote) {
        if (canVote) FeedInteractionsStore.voteOf(model.accountId, card.id) else 0
    }
    val context = LocalContext.current
    val uriHandler = LocalUriHandler.current
    val header = remember(feed, vault?.name, card.title) {
        FeedDisplay.formatFeedHeader(feed, currentSpaceName = vault?.name, title = card.title)
    }
    val (_, parsedTitle) = remember(feed, card.title) { FeedDisplay.parseFeedTitle(feed, card.title) }
    val displayTitle = parsedTitle.ifBlank { card.displayTitle }
    val related = place == FeedCardPlace.RELATED
    val wall = place == FeedCardPlace.WALL
    val latest = place == FeedCardPlace.LATEST
    val linkStyle = card.payload["preview"]["links"].str ?: Settings.linkStyle
    val links = remember(card.id, card.updatedAt, latest, linkStyle) {
        if (latest && linkStyle != "off") FeedPostMedia.linksToCard(card.title, card.content, feed) else emptyList()
    }
    val shownLinks = links.take(FeedPostMedia.MAX_LINK_CARDS)
    val excerpt = remember(card.id, card.updatedAt, feed.images, feed.platform, place, links) {
        // With links under it, more of the text is read, as the lines that are only their addresses go.
        val most = when {
            related -> 180
            wall -> 140
            links.isNotEmpty() -> 1200
            else -> 360
        }
        FeedPostMedia.excerptWithout(FeedDisplay.feedPreviewExcerpt(card.content, feed.images, maxChars = most, platform = feed.platform), shownLinks)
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
    var showSaveToSpace by remember(card.id) { mutableStateOf(false) }
    var showWhyRanked by remember(card.id) { mutableStateOf(false) }
    val homeVault = model.vault(card.vaultId)
    val saveDestinations = remember(model.vaults, model.lockedVaults) {
        ForwardEntry.destinations(model.vaults, model.lockedVaults)
    }
    val canSaveToSpace = !model.viewOnly && !card.deleted && !card.viewOnce && saveDestinations.isNotEmpty()
    val canManage = model.canManage(card) && !card.deleted
    val canPin = model.canPin(card)
    val canMuteAuthor = !model.viewOnly && vault != null && vault.isAdmin && vault.isFeedSpace && !vault.isEncrypted &&
        !FeedDisplay.isGenericAnonymousAuthor(feed.author)
    val allowImageProxy = !model.viewOnly && homeVault != null && model.mayUseFeedAi(homeVault.id) && (vault == null || model.mayUseFeedAi(vault.id))
    val allowAvatarProxy = allowImageProxy
    val isSensitive = SpaceFeedSettings.isFeedCardSensitive(feed, vault?.chat?.feed) ||
        (homeVault?.chat?.feed !== vault?.chat?.feed && SpaceFeedSettings.isFeedCardSensitive(feed, homeVault?.chat?.feed))
    val safeUrl = PttFeeds.safeHttpUrl(feed.url)
    val openOriginal: () -> Unit = {
        model.markFeedCardRead(card.id)
        safeUrl?.let { runCatching { uriHandler.openUri(it) } }
    }

    val ownCard = place == FeedCardPlace.ALONE || wall || latest
    val cardBg = if (isRead) Theme.surface.copy(alpha = 0.72f) else Theme.surface
    val titleColor = if (isRead) Theme.muted else Theme.text

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .then(if (ownCard) Modifier.clip(RoundedCornerShape(14.dp)) else Modifier)
            .background(cardBg)
            .then(if (ownCard) Modifier.border(1.dp, Theme.line, RoundedCornerShape(14.dp)) else Modifier)
            .combinedClickable(onLongClickLabel = "Post actions", onLongClick = { menuOpen = true }, onClick = onOpen),
    ) {
        if (wall) FeedWallMedia(card, previewImages, allowImageProxy, onOpen)
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = if (related) 0.dp else 12.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            // Left column: Avatar + unread dot
            if (!related && !wall && !latest) Column(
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
                    allowProxy = allowAvatarProxy,
                    proxyOnError = allowAvatarProxy,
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
                        if (relTime.label.isNotEmpty() && !latest) {
                            Text("· ${relTime.label}", fontSize = 12.sp, color = Theme.muted)
                        }
                        if (isSensitive) {
                            Text(
                                text = "Sensitive",
                                fontSize = 10.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = Theme.alert,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(Theme.alert.copy(alpha = 0.12f))
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                        if (card.pinnedAt != null) {
                            Icon(Icons.Outlined.PushPin, "Pinned", Modifier.size(12.dp), tint = Theme.accent)
                        }
                        if (ranked != null && !related) {
                            Row(
                                modifier = Modifier
                                    .semantics { contentDescription = "Rank score ${ranked.score}" }
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(if (showWhyRanked) Theme.accentSoft else Theme.sunken)
                                    .border(1.dp, if (showWhyRanked) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                    .clickable { showWhyRanked = !showWhyRanked }
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(Icons.Outlined.StarOutline, null, Modifier.size(11.dp), tint = Theme.accent)
                                Text(
                                    text = "${ranked.score}",
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = Theme.accent,
                                )
                            }
                        }
                    }

                    // ⋯, or in Latest a long press: what can be done with the post, which has nothing to edit
                    Box {
                        if (!latest) {
                            IconButton(
                                onClick = { menuOpen = true },
                                modifier = Modifier.size(28.dp),
                            ) {
                                Icon(Icons.Outlined.MoreHoriz, "Post actions", Modifier.size(18.dp), tint = Theme.muted)
                            }
                        } else if (safeUrl != null) {
                            IconButton(onClick = openOriginal, modifier = Modifier.size(28.dp)) {
                                Icon(Icons.AutoMirrored.Outlined.OpenInNew, "Open original post", Modifier.size(16.dp), tint = Theme.muted)
                            }
                        }
                        DropdownMenu(
                            expanded = menuOpen,
                            onDismissRequest = { menuOpen = false },
                            containerColor = Theme.raised,
                        ) {
                            DropdownMenuItem(
                                text = { Text("Open") },
                                leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Comment, null, Modifier.size(18.dp)) },
                                onClick = { menuOpen = false; onOpen() },
                            )
                            if (safeUrl != null) {
                                DropdownMenuItem(
                                    text = { Text("Open original") },
                                    leadingIcon = { Icon(Icons.AutoMirrored.Outlined.OpenInNew, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; openOriginal() },
                                )
                            }
                            DropdownMenuItem(
                                text = { Text(if (isRead) "Mark as unread" else "Mark as read") },
                                leadingIcon = {
                                    Icon(if (isRead) Icons.Outlined.MarkEmailUnread else Icons.Outlined.MarkEmailRead, null, Modifier.size(18.dp))
                                },
                                onClick = {
                                    menuOpen = false
                                    if (isRead) model.markFeedCardUnread(card.id) else model.markFeedCardRead(card.id)
                                },
                            )
                            if (canSaveToSpace) {
                                DropdownMenuItem(
                                    text = { Text("Save to Space…") },
                                    leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Forward, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; showSaveToSpace = true },
                                )
                            }
                            SaveFeedPhotosItem(card) { menuOpen = false }
                            if (canPin) {
                                DropdownMenuItem(
                                    text = { Text(if (card.pinnedAt != null) "Unpin" else "Pin") },
                                    leadingIcon = { Icon(Icons.Outlined.PushPin, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; model.togglePin(card, card.pinnedAt == null) },
                                )
                            }
                            if (!model.viewOnly && !card.archived && !card.deleted) {
                                val reminder = model.entryReminders.remindersForCard(card.id).firstOrNull()
                                DropdownMenuItem(
                                    text = { Text(reminder?.let { "Reminder · ${EntryReminders.formatReminderTime(it.remindAt)}" } ?: "Remind…") },
                                    leadingIcon = { Icon(Icons.Outlined.Notifications, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; model.panel = EntryPanel.Remind(card.id) },
                                )
                            }
                            if (onSelect != null) {
                                DropdownMenuItem(
                                    text = { Text("Select") },
                                    leadingIcon = { Icon(Icons.Outlined.Check, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; onSelect() },
                                )
                            }
                            if (canVote) {
                                HorizontalDivider(color = Theme.line)
                                FeedVoteMenuItem("More like this", on = vote == 1, Icons.Outlined.ThumbUp) {
                                    menuOpen = false
                                    voteOnFeedPost(model, card, homeVault, if (vote == 1) 0 else 1, sayTakenBack)
                                }
                                FeedVoteMenuItem("Less like this", on = vote == -1, Icons.Outlined.ThumbDown) {
                                    menuOpen = false
                                    voteOnFeedPost(model, card, homeVault, if (vote == -1) 0 else -1, sayTakenBack)
                                }
                            }
                            HorizontalDivider(color = Theme.line)
                            DropdownMenuItem(
                                text = { Text("Copy") },
                                leadingIcon = { Icon(Icons.Outlined.ContentCopy, null, Modifier.size(18.dp)) },
                                onClick = {
                                    menuOpen = false
                                    copyToClipboard(context, listOf(card.title, Doc.plainText(card.content)).filter { it.isNotBlank() }.joinToString("\n\n"), "Post")
                                    model.say("Copied")
                                },
                            )
                            if (safeUrl != null) {
                                DropdownMenuItem(
                                    text = { Text("Copy original link") },
                                    leadingIcon = { Icon(Icons.Outlined.Link, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; copyToClipboard(context, safeUrl, "Original link"); model.say("Link copied") },
                                )
                            }
                            if (canManage) {
                                DropdownMenuItem(
                                    text = { Text("Share…") },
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
                                        text = { Text("Hide posts from $rawAuthor") },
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
                                if (card.archived) DropdownMenuItem(
                                    text = { Text("Unarchive") },
                                    leadingIcon = { Icon(Icons.Outlined.Archive, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; model.archive(listOf(card.id), false) },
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
                if (wall) {
                    val caption = aiSummary?.summary?.trim().takeIf { allowAiExpand }.orEmpty().ifEmpty { displayTitle.ifBlank { excerpt } }
                    if (caption.isNotBlank()) Text(caption, fontSize = 13.sp, lineHeight = 18.sp, color = titleColor)
                } else if (displayTitle.isNotBlank()) {
                    Text(
                        text = displayTitle,
                        fontSize = 15.sp,
                        lineHeight = 20.sp,
                        fontWeight = if (isRead) FontWeight.Medium else FontWeight.SemiBold,
                        color = titleColor,
                        maxLines = if (latest) 2 else Int.MAX_VALUE,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                // Expandable 2-tier AI summary (unclamped summary -> inline fuller detailSummary, steady typography, expand_summary signal)
                if (!wall && !latest && allowAiExpand && aiSummary != null && aiSummary.summary.isNotBlank()) {
                    FeedCardExpandableAiSummary(
                        card = card,
                        ai = aiSummary,
                        spaceSummaryLang = homeVault?.chat?.feed?.summaryLang,
                        hasComments = feed.isPttArticle || (feed.isDcardArticle && (commentCount ?: 0) > 0),
                        onOpenComments = onOpenComments,
                        onExpand = onExpandSummary,
                    )
                }

                // Multi-line excerpt
                if (!wall && excerpt.isNotBlank() && excerpt != displayTitle && (latest || !excerpt.equals(aiSummary?.summary?.trim(), ignoreCase = true))) {
                    Text(
                        text = excerpt,
                        fontSize = 13.5.sp,
                        lineHeight = 19.sp,
                        color = Theme.muted,
                        maxLines = if (related) 3 else 5,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                // Compact preview thumbnails (Dcard stickers render compact, borderless, max 140dp)
                if (previewImages.isNotEmpty() && !related && !wall) {
                    val allStickers = previewImages.all { FeedDisplay.isDcardStickerUrl(it) }
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        for (imgUrl in previewImages) {
                            val isSticker = FeedDisplay.isDcardStickerUrl(imgUrl)
                            FeedRemoteImage(
                                url = imgUrl,
                                contentDescription = if (isSticker) "View sticker" else "Post image",
                                modifier = if (isSticker || allStickers) {
                                    Modifier.widthIn(max = 140.dp).heightIn(max = 140.dp)
                                } else {
                                    Modifier
                                        .weight(1f)
                                        .height(if (previewImages.size == 1) 150.dp else 96.dp)
                                },
                                contentScale = if (isSticker) ContentScale.Fit else ContentScale.Crop,
                                allowProxy = allowImageProxy,
                                maxDim = 480,
                                showBrokenLink = false,
                                isSticker = isSticker,
                                onClick = onOpen,
                            )
                        }
                    }
                }

                // Those saved to Drive, which are the entry's own.
                if (!related && !wall) {
                    androidx.compose.foundation.layout.BoxWithConstraints { AttachedPhotos(card, maxWidth, edgeToEdge = false) }
                }

                // Dcard's own tags, then the AI's topics; each filters the feed
                val topics = remember(feed.dcardTopics, aiSummary, allowAiExpand, latest) {
                    val own = feed.dcardTopics.take(3)
                    val known = own.mapTo(HashSet()) { FeedDigest.feedLabelKey(it) }
                    own + aiSummary?.labels.orEmpty().takeIf { allowAiExpand && !latest }.orEmpty().filter { known.add(FeedDigest.feedLabelKey(it)) }.take(3)
                }
                if (topics.isNotEmpty()) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        for (topic in topics) {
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

                for (url in shownLinks) {
                    val shortMedia = remember(url) { ShortMediaLink.parse(url) }
                    if (shortMedia != null) ShortMediaLinkCard(shortMedia, card.createdAt, allowImageProxy, autoLoad = false) { onOpen() }
                    else LinkCard(url, compact = linkStyle == "compact", preview = allowImageProxy, inBubble = true, fullWidth = false)
                }
                val moreLinks = links.size - shownLinks.size
                if (moreLinks > 0) Text("and $moreLinks more ${if (moreLinks == 1) "link" else "links"}", fontSize = 12.sp, color = Theme.muted)

                if (showWhyRanked && ranked != null && !related) FeedWhyRanked(ranked)

                // Footer stats & interactive Like / Save row (synced across For You, Latest, and Detail)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.weight(1f)) {
                        FeedStatsStrip(
                            card = card, commentCount = commentCount, vault = homeVault, interactive = true, sayTakenBack = sayTakenBack,
                            onOpenComments = onOpenComments,
                        )
                    }
                    if (latest) Text(remember(card.createdAt) { android.text.format.DateFormat.getTimeFormat(context).format(java.util.Date(card.createdAt)) }, fontSize = 12.sp, color = Theme.muted, maxLines = 1)
                }
            }
        }
    }
    if (showSaveToSpace && canSaveToSpace) {
        ForwardSpaceDialog(
            cards = listOf(card),
            destinations = saveDestinations,
            onDismiss = { showSaveToSpace = false },
            titleOverride = "Save to Space",
        ) { dest ->
            showSaveToSpace = false
            model.forwardEntries(listOf(card), dest)
        }
    }
}

/**
 * Expandable 2-tier AI summary bar on Feed cards, matching Web PRs #130/#136/#142 (`FeedNewsroom.tsx`):
 * - Collapsed: unclamped `ai.summary` clickable toggle with expand/collapse chevron (steady normal font weight).
 * - Expanded: reveals richer `ai.detailSummary` inline (selectable, non-navigating; no redundant "Read full post →")
 *   and emits `expand_summary` signal once on expand.
 */
@Composable
private fun FeedCardExpandableAiSummary(
    card: Card,
    ai: FeedCardAi,
    spaceSummaryLang: String? = null,
    hasComments: Boolean = false,
    onOpenComments: () -> Unit = {},
    onExpand: (() -> Unit)? = null,
) {
    val model = LocalModel.current
    var expanded by remember(card.id) { mutableStateOf(false) }
    var loadingDetail by remember(card.id) { mutableStateOf(false) }
    var detailError by remember(card.id) { mutableStateOf<String?>(null) }
    val detailText = ai.detailSummary.trim()
    val stopPropInteraction = remember { MutableInteractionSource() }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(if (expanded) Theme.accentSoft.copy(alpha = 0.55f) else Theme.sunken)
            .border(
                1.dp,
                if (expanded) Theme.accent.copy(alpha = 0.45f) else Theme.line,
                RoundedCornerShape(10.dp),
            ),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .semantics {
                    contentDescription = if (expanded) "Collapse AI summary" else "Expand AI summary"
                }
                .clickable(role = Role.Button) {
                    val opening = !expanded
                    expanded = opening
                    if (opening) {
                        // The summary is the post, for many. One already read keeps its time, or it would jump in the Read
                        // list, which goes by that, while it's being read.
                        if (card.id !in model.readFeedIds) model.markFeedCardRead(card.id)
                        onExpand?.invoke()
                    }
                }
                .padding(horizontal = 9.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(Icons.Outlined.AutoAwesome, null, Modifier.padding(top = 2.dp).size(13.5.dp), tint = Theme.accent)
            Text(
                text = ai.summary,
                fontSize = 12.5.sp,
                lineHeight = 17.5.sp,
                fontWeight = FontWeight.Normal,
                color = Theme.text,
                modifier = Modifier.weight(1f),
            )
            Icon(
                if (expanded) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
                tint = Theme.muted,
            )
        }
        if (expanded) {
            HorizontalDivider(color = Theme.line.copy(alpha = 0.7f))
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(interactionSource = stopPropInteraction, indication = null) {}
                    .padding(horizontal = 9.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (detailText.isNotEmpty()) {
                    SelectionContainer {
                        Text(
                            text = detailText,
                            fontSize = 12.5.sp,
                            lineHeight = 18.sp,
                            fontWeight = FontWeight.Normal,
                            color = Theme.text,
                        )
                    }
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = if (loadingDetail) "Generating fuller summary…" else "Full breakdown not generated for this older summary yet.",
                            fontSize = 12.sp,
                            color = Theme.muted,
                            modifier = Modifier.weight(1f),
                        )
                        if (!loadingDetail) {
                            Text(
                                text = "Generate fuller summary",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = Theme.accent,
                                modifier = Modifier
                                    .clickable {
                                        if (loadingDetail) return@clickable
                                        val accId = model.accountId
                                        val api = model.api
                                        if (model.viewOnly || !model.mayUseFeedAi(card.vaultId)) return@clickable
                                        val profileLang = FeedAutoSummarizeCache.peekPrefs(accId)?.lang?.takeIf { it.isNotBlank() }
                                            ?: FeedInteractionsStore.profileOf(accId).lang.trim().takeIf { it.isNotBlank() }
                                        val targetLang = dev.notesapp.core.FeedDigest.resolveFeedCardSummaryLang(
                                            spaceSummaryLang = spaceSummaryLang,
                                            profileLang = profileLang,
                                            deviceLang = FeedAutoSummarizeCache.canonicalDeviceLang(),
                                            card = card,
                                        )
                                        loadingDetail = true
                                        detailError = null
                                        model.scope.launch {
                                            try {
                                                if (model.accountId != accId) return@launch
                                                val res = api.enrichFeedDigest(
                                                    cardIds = listOf(card.id),
                                                    vaultId = card.vaultId,
                                                    lang = targetLang,
                                                    maxItems = 1,
                                                    force = true,
                                                )
                                                if (
                                                    model.accountId != accId ||
                                                    model.viewOnly ||
                                                    !model.mayUseFeedAi(card.vaultId)
                                                ) return@launch
                                                val match = res.enriched.firstOrNull { it.cardId == card.id }
                                                if (match != null && match.summary.isNotBlank()) {
                                                    FeedInteractionsStore.putCardAiBatch(accId, listOf(match))
                                                    FeedAutoSummarizeCache.putCachedCardAiBatch(accId, listOf(match))
                                                }
                                                if (match == null || match.detailSummary.isBlank()) {
                                                    detailError = "Could not generate fuller summary."
                                                }
                                            } catch (e: CancellationException) {
                                                throw e
                                            } catch (e: Exception) {
                                                if (model.accountId == accId) {
                                                    detailError = PttFeeds.friendlyError(e, "Could not generate fuller summary.")
                                                }
                                            } finally {
                                                if (model.accountId == accId) loadingDetail = false
                                            }
                                        }
                                    }
                                    .padding(horizontal = 4.dp, vertical = 2.dp),
                            )
                        }
                    }
                }
                detailError?.let { Text(it, fontSize = 11.5.sp, color = Theme.alert) }
                if (hasComments) FeedCardCommentSummary(card, spaceSummaryLang, onOpenComments)
            }
        }
    }
}

/** More or Less like this in a post's menu, ticked while it's on. */
@Composable
fun FeedVoteMenuItem(label: String, on: Boolean, icon: androidx.compose.ui.graphics.vector.ImageVector, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label) },
        leadingIcon = { Icon(icon, null, Modifier.size(18.dp), tint = if (on) Theme.accent else Theme.text) },
        trailingIcon = if (on) {
            { Icon(Icons.Outlined.Check, "On", Modifier.size(18.dp), tint = Theme.accent) }
        } else null,
        onClick = onClick,
    )
}

/** Shared stats & interactive Like / Save row for Feed cards & Post Detail headers. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedStatsStrip(
    card: Card,
    commentCount: Int?,
    modifier: Modifier = Modifier,
    vault: Vault? = null,
    interactive: Boolean = false,
    sayTakenBack: Boolean = true,
    onOpenComments: (() -> Unit)? = null,
) {
    val feed = card.feed ?: return
    val model = LocalModel.current
    val interactRev = FeedInteractionsStore.version
    val canInteract = interactive && FeedInteractionsStore.canInteractWithFeedCard(card, vault, model.viewOnly)
    val vote = remember(interactRev, model.accountId, card.id, canInteract) {
        if (canInteract) FeedInteractionsStore.voteOf(model.accountId, card.id) else 0
    }
    val liked = vote == 1
    val isSaved = remember(interactRev, model.accountId, card.id, canInteract) {
        if (canInteract) FeedInteractionsStore.isSaved(model.accountId, card.id) else false
    }
    val isPtt = feed.platform.equals("ptt", ignoreCase = true)
    val isDcard = feed.isDcardArticle
    val impressions = remember(feed.dcardImpressions, feed.dcardImpressionLabel) {
        DcardParser.formatImpressionsDisplay(feed.dcardImpressions, feed.dcardImpressionLabel)
    }
    val hasAny = canInteract ||
        (isPtt && (!feed.pttPushLabel.isNullOrBlank() || (feed.pttPushScore ?: 0) != 0)) ||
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
        if (canInteract) {
            val baseLikeColor = if (isDcard && (feed.dcardLikeCount ?: 0) > 0) {
                when (DcardParser.likeTone(feed.dcardLikeCount)) {
                    PttPushTone.BOOM -> Theme.alert
                    PttPushTone.HOT -> Color(0xFFD97706)
                    PttPushTone.WARM -> Theme.accent
                    else -> Theme.muted
                }
            } else Theme.muted
            val likeTint = if (liked) Theme.alert else baseLikeColor
            val likeLabel = if (isDcard && (feed.dcardLikeCount ?: 0) > 0) {
                DcardParser.formatCountLabel(feed.dcardLikeCount)
            } else if (liked) "Liked" else "Like"
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
                modifier = Modifier
                    .semantics { contentDescription = if (liked) "Unlike post" else "Like post" }
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (liked) Theme.alert.copy(alpha = 0.12f) else Color.Transparent)
                    .clickable(role = Role.Button) {
                        voteOnFeedPost(model, card, vault, if (liked) 0 else 1, sayTakenBack)
                    }
                    .padding(horizontal = 5.dp, vertical = 2.dp),
            ) {
                Icon(
                    if (liked) Icons.Filled.Favorite else Icons.Outlined.FavoriteBorder,
                    contentDescription = null,
                    modifier = Modifier.size(14.5.dp),
                    tint = likeTint,
                )
                Text(
                    likeLabel,
                    fontSize = 12.sp,
                    fontWeight = if (liked || (isDcard && (feed.dcardLikeCount ?: 0) > 0)) FontWeight.SemiBold else FontWeight.Medium,
                    color = likeTint,
                )
            }
        } else if (isDcard && (feed.dcardLikeCount ?: 0) > 0) {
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
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
                modifier = if (onOpenComments != null) {
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .clickable(onClickLabel = "Open comments", role = Role.Button, onClick = onOpenComments)
                        .padding(horizontal = 5.dp, vertical = 2.dp)
                } else Modifier,
            ) {
                Icon(Icons.AutoMirrored.Outlined.Comment, "Comments", Modifier.size(13.5.dp), tint = Theme.muted)
                Text(
                    if (isDcard) DcardParser.formatCountLabel(commentCount) else commentCount.toString(),
                    fontSize = 12.sp,
                    color = Theme.muted,
                )
            }
        }
        if (canInteract) {
            val saveTint = if (isSaved) Theme.accent else Theme.muted
            val saveLabel = if (isDcard && (feed.dcardCollectionCount ?: 0) > 0) {
                DcardParser.formatCountLabel(feed.dcardCollectionCount)
            } else if (isSaved) "Saved" else "Save"
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
                modifier = Modifier
                    .semantics { contentDescription = if (isSaved) "Remove bookmark" else "Bookmark post" }
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (isSaved) Theme.accentSoft else Color.Transparent)
                    .clickable(role = Role.Button) {
                        val nextSaved = !isSaved
                        val accId = model.accountId
                        val api = model.api
                        val viewOnly = model.viewOnly
                        model.scope.launch {
                            if (model.accountId != accId) return@launch
                            val res = FeedInteractionsStore.setSaved(accId, card, vault, viewOnly, nextSaved, api)
                            if (model.accountId != accId) return@launch
                            val error = res.exceptionOrNull()
                            model.say(
                                when {
                                    error != null -> PttFeeds.friendlyError(error, "Could not save feedback.")
                                    nextSaved -> "Saved post"
                                    else -> "Removed from saved"
                                },
                            )
                        }
                    }
                    .padding(horizontal = 5.dp, vertical = 2.dp),
            ) {
                Icon(
                    if (isSaved) Icons.Filled.Bookmark else Icons.Outlined.BookmarkBorder,
                    contentDescription = null,
                    modifier = Modifier.size(14.5.dp),
                    tint = saveTint,
                )
                Text(
                    saveLabel,
                    fontSize = 12.sp,
                    fontWeight = if (isSaved) FontWeight.SemiBold else FontWeight.Medium,
                    color = saveTint,
                )
            }
        } else if (isDcard && (feed.dcardCollectionCount ?: 0) > 0) {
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

/** The feed's order and a menu to change it, said as "Sort posts: Newest". */
@Composable
private fun <T> FeedSortChip(what: String, choices: List<T>, picked: T, label: (T) -> String, onPick: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(
            modifier = Modifier
                .semantics { contentDescription = "$what: ${label(picked)}" }
                .clip(RoundedCornerShape(999.dp))
                .background(Theme.sunken)
                .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
                .clickable { open = true }
                .padding(horizontal = 9.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.SwapVert, contentDescription = null, modifier = Modifier.size(13.dp), tint = Theme.muted)
            Text(label(picked), fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.text, maxLines = 1)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = Theme.raised) {
            for (choice in choices) {
                val selected = choice == picked
                DropdownMenuItem(
                    text = {
                        Text(
                            label(choice),
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (selected) Theme.accent else Theme.text,
                        )
                    },
                    onClick = { open = false; onPick(choice) },
                )
            }
        }
    }
}
