package dev.notesapp.app

import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.CardType
import dev.notesapp.core.Doc
import dev.notesapp.core.PttComment
import dev.notesapp.core.PttCommentsResponse
import dev.notesapp.core.PttCommentsSummaryResponse
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.PttPushTone
import dev.notesapp.core.SpaceFeedItem
import dev.notesapp.core.Vault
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

private object PttColors {
    val badgeBg: Color @Composable get() = Theme.p.codeTitle.copy(alpha = 0.16f)
    val badgeFg: Color @Composable get() = Theme.p.codeTitle
    val boomBg: Color @Composable get() = Theme.alert.copy(alpha = 0.18f)
    val boomFg: Color @Composable get() = Theme.alert
    val hotBg: Color @Composable get() = Theme.p.codeNumber.copy(alpha = 0.18f)
    val hotFg: Color @Composable get() = Theme.p.codeNumber
    val warmBg: Color @Composable get() = Theme.p.codeString.copy(alpha = 0.16f)
    val warmFg: Color @Composable get() = Theme.p.codeString
    val booBg: Color @Composable get() = Theme.muted.copy(alpha = 0.16f)
    val booFg: Color @Composable get() = Theme.muted
    val userFg: Color @Composable get() = Theme.p.codeNumber
}

@Composable
fun PttPushBadge(label: String?, score: Int?) {
    val text = label?.trim()?.takeIf { it.isNotEmpty() }
        ?: score?.takeIf { it != 0 }?.let { PttFeeds.formatPushLabel(it) }
        ?: return
    val (bg, fg) = when (PttFeeds.pushTone(text, score)) {
        PttPushTone.BOOM -> PttColors.boomBg to PttColors.boomFg
        PttPushTone.HOT -> PttColors.hotBg to PttColors.hotFg
        PttPushTone.WARM -> PttColors.warmBg to PttColors.warmFg
        PttPushTone.BOO -> PttColors.booBg to PttColors.booFg
        PttPushTone.NEUTRAL -> Theme.sunken to Theme.muted
    }
    Text(
        text = text,
        color = fg,
        fontSize = 11.sp,
        fontWeight = FontWeight.Bold,
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(bg)
            .padding(horizontal = 6.dp, vertical = 1.dp),
    )
}

/** Feed attribution strip (platform pill, PTT board + push score, author/source, and Open ↗ link). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedSourceHeader(feed: CardFeedSource, modifier: Modifier = Modifier) {
    val uriHandler = LocalUriHandler.current
    val safeUrl = PttFeeds.safeHttpUrl(feed.url)
    val isPtt = feed.platform.equals("ptt", ignoreCase = true)
    val who = feed.author?.takeIf { it.isNotBlank() } ?: feed.source?.takeIf { it.isNotBlank() }
    val secondary = if (!feed.author.isNullOrBlank() && !feed.source.isNullOrBlank() && feed.source != feed.author) feed.source else null

    FlowRow(
        modifier = modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = feed.platformLabel,
            color = if (isPtt) PttColors.badgeFg else Theme.text,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(if (isPtt) PttColors.badgeBg else Theme.sunken)
                .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
                .padding(horizontal = 7.dp, vertical = 1.dp),
        )
        if (isPtt) {
            feed.pttBoard?.takeIf { it.isNotBlank() }?.let { board ->
                Text(
                    text = board,
                    color = Theme.text,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Theme.sunken)
                        .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
                        .padding(horizontal = 6.dp, vertical = 1.dp),
                )
            }
            PttPushBadge(feed.pttPushLabel, feed.pttPushScore)
        }
        if (who != null) {
            Text(who, color = Theme.text, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (secondary != null) {
            Text("· $secondary", color = Theme.muted, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (safeUrl != null) {
            Text(
                text = "Open ↗",
                color = Theme.accent,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.clickable { runCatching { uriHandler.openUri(safeUrl) } },
            )
        }
    }
}

/** Expandable inline PTT推文 button inside a stream bubble. */
@Composable
fun PttBubbleCommentsToggle(card: Card) {
    val feed = card.feed ?: return
    if (!feed.isPttArticle || card.deleted || card.seq <= 0L) return
    var open by remember(card.id) { mutableStateOf(false) }
    val count = feed.pttCommentCount

    Column(Modifier.padding(top = 6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            text = when {
                open -> "收起推文"
                count != null && count > 0 -> "💬 推文 ($count)"
                else -> "💬 查看推文"
            },
            color = if (open) Theme.accent else Theme.text,
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(Theme.sunken)
                .border(1.dp, if (open) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                .clickable { open = !open }
                .padding(horizontal = 9.dp, vertical = 3.dp),
        )
        if (open) {
            PttCommentsSection(card = card, compact = true)
        }
    }
}

private enum class PttCommentFilter { ALL, PUSH, BOO, OP }
private enum class FeedBusyAction { SYNC, REMOVE }

private const val INITIAL_VISIBLE_PTT_COMMENTS = 80
private val EXPLICIT_FLOOR_JUMP_RE = Regex("^(?:#(\\d{1,5})|(\\d{1,5})[fF樓])$")
private val BARE_DIGITS_RE = Regex("^\\d{1,5}$")
private const val MAX_COMMENT_IMAGE_BYTES = 2 * 1024 * 1024
private const val MAX_IMAGE_REDIRECTS = 3

private val commentThumbCache = object : LruCache<String, ImageBitmap>(48) {}
private val commentThumbSemaphore = Semaphore(4)

private fun isPublicAddress(addr: InetAddress): Boolean {
    if (addr.isAnyLocalAddress || addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isSiteLocalAddress || addr.isMulticastAddress) {
        return false
    }
    val raw = addr.address
    if (addr is Inet4Address && raw.size == 4) {
        val b0 = raw[0].toInt() and 0xFF
        val b1 = raw[1].toInt() and 0xFF
        // Reject 0.0.0.0/8 and CGNAT 100.64.0.0/10
        if (b0 == 0 || (b0 == 100 && b1 in 64..127)) return false
    } else if (addr is Inet6Address && raw.size == 16) {
        val b0 = raw[0].toInt() and 0xFF
        // Reject IPv6 ULA fc00::/7
        if ((b0 and 0xFE) == 0xFC) return false
    }
    return true
}

private suspend fun fetchCommentThumbnail(url: String): ImageBitmap? {
    commentThumbCache.get(url)?.let { return it }
    return commentThumbSemaphore.withPermit {
        commentThumbCache.get(url)?.let { return@withPermit it }
        withContext(Dispatchers.IO) {
            try {
                var current = url
                for (hop in 0..MAX_IMAGE_REDIRECTS) {
                    val safe = PttFeeds.safeHttpUrl(current) ?: return@withContext null
                    val uri = URI(safe)
                    if (!uri.scheme.equals("https", ignoreCase = true)) return@withContext null
                    val host = uri.host?.takeIf { it.isNotBlank() } ?: return@withContext null
                    val addrs = InetAddress.getAllByName(host)
                    if (addrs.isEmpty() || addrs.any { !isPublicAddress(it) }) return@withContext null

                    val conn = uri.toURL().openConnection() as? HttpsURLConnection ?: return@withContext null
                    conn.connectTimeout = 6_000
                    conn.readTimeout = 8_000
                    conn.instanceFollowRedirects = false
                    conn.setRequestProperty("User-Agent", "Mozilla/5.0")
                    try {
                        val code = conn.responseCode
                        if (code in 300..399) {
                            val loc = conn.getHeaderField("Location")?.trim() ?: return@withContext null
                            if (hop == MAX_IMAGE_REDIRECTS) return@withContext null
                            current = uri.resolve(loc).toString()
                            continue
                        }
                        if (code !in 200..299) return@withContext null
                        val contentType = conn.contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
                        if (contentType.isNotEmpty() && !contentType.startsWith("image/")) return@withContext null
                        if (conn.contentLengthLong > MAX_COMMENT_IMAGE_BYTES) return@withContext null

                        val bytes = conn.inputStream.use { input ->
                            val out = ByteArrayOutputStream()
                            val buf = ByteArray(8192)
                            var total = 0
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                total += n
                                if (total > MAX_COMMENT_IMAGE_BYTES) return@withContext null
                                out.write(buf, 0, n)
                            }
                            out.toByteArray()
                        }
                        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@withContext null
                        var sample = 1
                        while (bounds.outWidth / sample > 480 || bounds.outHeight / sample > 480) sample *= 2
                        val bmp = BitmapFactory.decodeByteArray(
                            bytes,
                            0,
                            bytes.size,
                            BitmapFactory.Options().apply { inSampleSize = sample },
                        )?.asImageBitmap()
                        if (bmp != null) commentThumbCache.put(url, bmp)
                        return@withContext bmp
                    } finally {
                        conn.disconnect()
                    }
                }
                null
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
        }
    }
}

/** 同標題串 (`Re:` / `Fw:` series) navigator for PTT posts in the same space & board. */
@Composable
fun PttSeriesSection(card: Card) {
    val feed = card.feed ?: return
    if (!feed.platform.equals("ptt", ignoreCase = true)) return
    val seriesKey = PttFeeds.normalizeSeriesKey(feed.pttBoard, card.title) ?: return
    val model = LocalModel.current
    val siblings = remember(card.id, card.vaultId, seriesKey, model.index) {
        model.index.byId.values
            .filter {
                !it.deleted &&
                    it.type != CardType.tag &&
                    it.vaultId == card.vaultId &&
                    it.feed?.platform.equals("ptt", ignoreCase = true) &&
                    PttFeeds.normalizeSeriesKey(it.feed?.pttBoard, it.title) == seriesKey
            }
            .sortedWith(compareBy<Card> { it.createdAt }.thenBy { it.id })
    }
    if (siblings.size < 2) return

    var open by remember(card.id) { mutableStateOf(false) }
    val currentIdx = siblings.indexOfFirst { it.id == card.id }.coerceAtLeast(0)

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            text = "🧵 同標題串 (${currentIdx + 1}/${siblings.size}) ${if (open) "▴" else "▾"}",
            color = if (open) Theme.accent else Theme.text,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(Theme.sunken)
                .border(1.dp, if (open) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                .clickable { open = !open }
                .padding(horizontal = 10.dp, vertical = 4.dp),
        )
        if (open) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(Theme.sunken)
                    .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                    .padding(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                siblings.forEachIndexed { idx, sib ->
                    val isCurrent = sib.id == card.id
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(7.dp))
                            .background(if (isCurrent) Theme.accentSoft else Color.Transparent)
                            .clickable(enabled = !isCurrent) { model.openFeedPost(sib) }
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("${idx + 1}.", fontSize = 11.5.sp, color = Theme.muted)
                        PttPushBadge(sib.feed?.pttPushLabel, sib.feed?.pttPushScore)
                        Text(
                            text = sib.title.ifBlank { "(Untitled)" },
                            modifier = Modifier.weight(1f),
                            fontSize = 12.5.sp,
                            fontWeight = if (isCurrent) FontWeight.SemiBold else FontWeight.Normal,
                            color = Theme.text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (isCurrent) {
                            Text("目前", fontSize = 10.sp, fontWeight = FontWeight.Bold, color = Theme.accent)
                        }
                    }
                }
            }
        }
    }
}

/**
 * Live Taiwan PTT推文 viewer with:
 * - Split same-author comment merging (`FeedDisplay.mergePttComments`)
 * - 推/噓/原PO filters, floor-range search (`#50` / `50F`), relative timestamps
 * - In-place author highlight, focus filter (`Only comments by X`), and block/unblock tombstones (`vault.chat.feed.mutedAuthors`)
 * - Inline images (`http://` -> `/api/fetch-image` fallback), YouTube chips, `lurl.cc`/`myppt.cc` short-media cards, Refresh, and AI summary.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PttCommentsSection(
    card: Card,
    compact: Boolean = false,
    allowShortMediaPreview: Boolean = false,
    onOpenImage: ((String) -> Unit)? = null,
) {
    val feed = card.feed ?: return
    if (!feed.isPttArticle || card.deleted || card.seq <= 0L) return
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    val vault = model.vault(card.vaultId)
    val cloudAiAllowed = !model.viewOnly && vault != null && !vault.isEncrypted && vault.allowsCloudTranslate
    val canBlockAuthors = vault != null && vault.isAdmin && vault.isFeedSpace && !vault.isEncrypted

    var data by remember(card.id) { mutableStateOf<PttCommentsResponse?>(null) }
    var loading by remember(card.id) { mutableStateOf(true) }
    var refreshing by remember(card.id) { mutableStateOf(false) }
    var error by remember(card.id) { mutableStateOf<String?>(null) }
    var filter by remember(card.id) { mutableStateOf(PttCommentFilter.ALL) }
    var searchQuery by remember(card.id) { mutableStateOf("") }
    var highlightedUser by remember(card.id) { mutableStateOf<String?>(null) }
    var focusUser by remember(card.id) { mutableStateOf<String?>(null) }
    var peekedBlocked by remember(card.id) { mutableStateOf<Set<Int>>(emptySet()) }
    var showImages by remember(card.id) { mutableStateOf(true) }
    var showAll by remember(card.id) { mutableStateOf(false) }
    var summary by remember(card.id) { mutableStateOf<PttCommentsSummaryResponse?>(null) }
    var summarizing by remember(card.id) { mutableStateOf(false) }
    var summaryError by remember(card.id) { mutableStateOf<String?>(null) }
    var reqSeq by remember(card.id) { mutableIntStateOf(0) }
    var summarySeq by remember(card.id) { mutableIntStateOf(0) }

    val mutedAuthors = remember(vault?.chat?.feed?.mutedAuthors) {
        vault?.chat?.feed?.mutedAuthors.orEmpty().map { it.trim().trimStart('@').lowercase() }.toSet()
    }

    fun toggleBlockUser(userId: String, block: Boolean) {
        val targetVaultId = vault?.id ?: return
        val clean = userId.trim().trimStart('@')
        if (clean.isEmpty()) return
        scope.launch {
            val fresh = model.vault(targetVaultId) ?: return@launch
            val curChat = fresh.chat ?: dev.notesapp.core.VaultChatSettings()
            val curFeed = curChat.feed ?: dev.notesapp.core.SpaceFeedSettings(enabled = true)
            val curList = curFeed.mutedAuthors.orEmpty()
            val nextList = if (block) {
                dev.notesapp.core.SpaceFeedSettings.normalizeMuteList(curList + clean, stripLeadingAt = true)
            } else {
                curList.filterNot { it.trim().trimStart('@').equals(clean, ignoreCase = true) }.ifEmpty { null }
            }
            val nextChat = curChat.copy(feed = curFeed.copy(enabled = true, mutedAuthors = nextList)).normalized()
            runCatching {
                VaultEncryption(model).save(fresh, dev.notesapp.core.VaultChanges(chat = nextChat))
                model.say(if (block) "Blocked $clean" else "Unblocked $clean")
            }.onFailure { model.say("Couldn't update blocked authors.") }
        }
    }

    suspend fun fetchComments(targetCardId: String, refresh: Boolean) {
        val seq = ++reqSeq
        if (refresh) {
            refreshing = true
            summarySeq++
            summarizing = false
            summary = null
            summaryError = null
        } else {
            loading = true
            refreshing = false
        }
        error = null
        try {
            val res = model.api.pttComments(targetCardId, refresh)
            if (seq != reqSeq) return
            data = res
            model.recordLiveFeedCommentCount(targetCardId, res.comments.size)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (seq != reqSeq) return
            error = PttFeeds.friendlyError(e, "Could not load PTT comments.")
        } finally {
            if (seq == reqSeq) {
                loading = false
                refreshing = false
            }
        }
    }

    fun runSummary(force: Boolean) {
        val seq = ++summarySeq
        val targetId = card.id
        summarizing = true
        summaryError = null
        scope.launch {
            try {
                val res = model.api.summarizePttComments(targetId, force = force)
                if (seq == summarySeq) summary = res
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (seq == summarySeq) summaryError = PttFeeds.friendlyError(e, "Could not summarize comments.")
            } finally {
                if (seq == summarySeq) summarizing = false
            }
        }
    }

    LaunchedEffect(card.id) {
        summarySeq++
        data = null
        summary = null
        summarizing = false
        summaryError = null
        filter = PttCommentFilter.ALL
        searchQuery = ""
        highlightedUser = null
        focusUser = null
        peekedBlocked = emptySet()
        showAll = false
        fetchComments(card.id, refresh = false)
    }

    val current = data
    val authorId = (current?.authorId?.takeIf { it.isNotBlank() } ?: PttFeeds.extractAuthorId(feed.author)).lowercase()
    val merged = remember(current, card.createdAt) {
        dev.notesapp.core.FeedDisplay.mergePttComments(current?.comments.orEmpty(), postCreatedAt = card.createdAt)
    }
    val opCount = remember(merged, authorId) {
        if (authorId.isEmpty()) 0 else merged.count { it.userId.lowercase() == authorId }
    }
    val filtered = remember(merged, filter, authorId, focusUser, searchQuery, mutedAuthors) {
        var list = when (filter) {
            PttCommentFilter.ALL -> merged
            PttCommentFilter.PUSH -> merged.filter { it.tag == "推" }
            PttCommentFilter.BOO -> merged.filter { it.tag == "噓" }
            PttCommentFilter.OP -> if (authorId.isEmpty()) emptyList() else merged.filter { it.userId.lowercase() == authorId }
        }
        val targetUser = focusUser?.lowercase()
        if (!targetUser.isNullOrEmpty()) {
            list = list.filter { it.userId.lowercase() == targetUser }
        }
        val q = searchQuery.trim()
        if (q.isNotEmpty()) {
            val explicitFloor = EXPLICIT_FLOOR_JUMP_RE.matchEntire(q)
            list = when {
                explicitFloor != null -> {
                    val targetFloor = (explicitFloor.groupValues[1].ifEmpty { explicitFloor.groupValues[2] }).toIntOrNull()
                    list.filter { targetFloor != null && targetFloor in it.floor..it.endFloor }
                }
                BARE_DIGITS_RE.matches(q) -> {
                    val targetFloor = q.toIntOrNull()
                    list.filter { c ->
                        val isBlocked = c.userId.lowercase() in mutedAuthors && c.userId.lowercase() != authorId
                        (targetFloor != null && targetFloor in c.floor..c.endFloor) ||
                            (!isBlocked && (c.content.contains(q) || c.userId.contains(q)))
                    }
                }
                else -> {
                    val low = q.lowercase()
                    list.filter { c ->
                        val isBlocked = c.userId.lowercase() in mutedAuthors && c.userId.lowercase() != authorId
                        !isBlocked && (c.content.lowercase().contains(low) || c.userId.lowercase().contains(low))
                    }
                }
            }
        }
        list
    }
    val visible = if (showAll) filtered else filtered.take(INITIAL_VISIBLE_PTT_COMMENTS)
    val hiddenCount = (filtered.size - visible.size).coerceAtLeast(0)
    val canSummarize = !summarizing && !loading && !refreshing && current != null && current.comments.isNotEmpty()

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
            .then(if (compact) Modifier.clickable(interactionSource = null, indication = null) {} else Modifier)
            .padding(if (compact) 8.dp else 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Text("PTT 推文", fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Theme.text)
            if (current?.source == "bbs") {
                Text(
                    text = "BBS 即時",
                    fontSize = 10.5.sp,
                    fontWeight = FontWeight.Bold,
                    color = Theme.accent,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Theme.accentSoft)
                        .padding(horizontal = 6.dp, vertical = 1.dp),
                )
            }
            if (current != null) {
                PttPushBadge(current.pushLabel, current.netScore)
                Text("推 ${current.pushCount}", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = PttColors.warmFg)
                Text("噓 ${current.booCount}", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = PttColors.boomFg)
                Text("→ ${current.arrowCount}", fontSize = 12.sp, color = Theme.muted)
                Text("(${current.comments.size} 樓)", fontSize = 12.sp, color = Theme.muted)
            }
            if (cloudAiAllowed) {
                Text(
                    text = if (summarizing) "整理中…" else "AI 整理推文",
                    fontSize = 12.sp,
                    color = if (canSummarize) Theme.accent else Theme.muted,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier
                        .clip(RoundedCornerShape(7.dp))
                        .background(Theme.surface)
                        .border(1.dp, Theme.line, RoundedCornerShape(7.dp))
                        .clickable(enabled = canSummarize) { runSummary(force = false) }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                )
            }
            val canRefresh = !loading && !refreshing
            Text(
                text = if (refreshing) "更新中…" else "Refresh",
                fontSize = 12.sp,
                color = if (canRefresh) Theme.accent else Theme.muted,
                fontWeight = FontWeight.Medium,
                modifier = Modifier
                    .clip(RoundedCornerShape(7.dp))
                    .background(Theme.surface)
                    .border(1.dp, Theme.line, RoundedCornerShape(7.dp))
                    .clickable(enabled = canRefresh) {
                        val targetId = card.id
                        scope.launch { fetchComments(targetId, refresh = true) }
                    }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }

        summaryError?.let { Text(it, color = Theme.alert, fontSize = 12.sp) }

        summary?.let { s ->
            FeedCommentSummaryBox(
                summary = s,
                summarizing = summarizing,
                onRefresh = { runSummary(force = true) },
            )
        }

        when {
            loading -> Text("載入推文中…", fontSize = 12.5.sp, color = Theme.muted)
            error != null -> Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(error!!, Modifier.weight(1f), color = Theme.alert, fontSize = 12.5.sp)
                Text(
                    "Retry",
                    color = Theme.accent,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier
                        .clickable {
                            val targetId = card.id
                            scope.launch { fetchComments(targetId, refresh = true) }
                        }
                        .padding(start = 8.dp),
                )
            }
            current == null || current.comments.isEmpty() -> Text("目前尚無推文。", fontSize = 12.5.sp, color = Theme.muted)
            else -> {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    PttFilterChip("全部 (${current.comments.size})", filter == PttCommentFilter.ALL) { filter = PttCommentFilter.ALL }
                    PttFilterChip("推 (${current.pushCount})", filter == PttCommentFilter.PUSH) { filter = PttCommentFilter.PUSH }
                    PttFilterChip("噓 (${current.booCount})", filter == PttCommentFilter.BOO) { filter = PttCommentFilter.BOO }
                    if (authorId.isNotEmpty()) {
                        PttFilterChip("原PO ($opCount)", filter == PttCommentFilter.OP) { filter = PttCommentFilter.OP }
                    }
                    PttFilterChip(if (showImages) "圖片 開" else "圖片 關", showImages) { showImages = !showImages }
                    focusUser?.let { u ->
                        PttFilterChip("只看 $u ×", true) { focusUser = null }
                    }
                }

                BasicTextField(
                    value = searchQuery,
                    onValueChange = { searchQuery = it.take(64) },
                    singleLine = true,
                    textStyle = TextStyle(color = Theme.text, fontSize = 12.5.sp),
                    cursorBrush = SolidColor(Theme.accent),
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .background(Theme.surface)
                        .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    decorationBox = { inner ->
                        if (searchQuery.isEmpty()) {
                            Text("搜尋推文 / ID / #50 樓", fontSize = 12.sp, color = Theme.muted)
                        }
                        inner()
                    },
                )

                if (filtered.isEmpty()) {
                    Text("此篩選條件下沒有推文。", fontSize = 12.5.sp, color = Theme.muted)
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                        for (comment in visible) {
                            key("${comment.floor}-${comment.endFloor}-${comment.userId}") {
                                val isOp = authorId.isNotEmpty() && comment.userId.lowercase() == authorId
                                val isBlocked = !isOp && comment.userId.lowercase() in mutedAuthors
                                val isPeeked = comment.floor in peekedBlocked
                                val isHighlighted = highlightedUser != null && comment.userId.equals(highlightedUser, ignoreCase = true)
                                MergedPttCommentRow(
                                    card = card,
                                    comment = comment,
                                    isOp = isOp,
                                    isHighlighted = isHighlighted,
                                    isBlocked = isBlocked,
                                    isPeeked = isPeeked,
                                    canBlock = canBlockAuthors && !isOp,
                                    showImages = showImages,
                                    allowShortMediaPreview = allowShortMediaPreview,
                                    onToggleHighlight = { uid ->
                                        highlightedUser = if (highlightedUser.equals(uid, ignoreCase = true)) null else uid
                                    },
                                    onFocusUser = { uid ->
                                        focusUser = if (focusUser.equals(uid, ignoreCase = true)) null else uid
                                    },
                                    onToggleBlock = { uid, blk -> toggleBlockUser(uid, blk) },
                                    onTogglePeek = { fl ->
                                        peekedBlocked = if (fl in peekedBlocked) peekedBlocked - fl else peekedBlocked + fl
                                    },
                                    onOpenImage = { url ->
                                        if (onOpenImage != null) onOpenImage(url)
                                        else runCatching { uriHandler.openUri(url) }
                                    },
                                )
                            }
                        }
                    }
                }

                if (hiddenCount > 0) {
                    Text(
                        text = "顯示全部 ${filtered.size} 則推文（尚有 $hiddenCount 則）",
                        color = Theme.accent,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier.clickable { showAll = true }.padding(top = 4.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun PttFilterChip(label: String, active: Boolean, onClick: () -> Unit) {
    Text(
        text = label,
        fontSize = 12.sp,
        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
        color = if (active) Theme.text else Theme.muted,
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (active) Theme.accentSoft else Theme.surface)
            .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 3.dp),
    )
}

@Composable
private fun MergedPttCommentRow(
    card: Card,
    comment: dev.notesapp.core.MergedPttComment,
    isOp: Boolean,
    isHighlighted: Boolean,
    isBlocked: Boolean,
    isPeeked: Boolean,
    canBlock: Boolean,
    showImages: Boolean,
    allowShortMediaPreview: Boolean,
    onToggleHighlight: (String) -> Unit,
    onFocusUser: (String) -> Unit,
    onToggleBlock: (String, Boolean) -> Unit,
    onTogglePeek: (Int) -> Unit,
    onOpenImage: (String) -> Unit,
) {
    val floorLabel = if (comment.endFloor > comment.floor) "${comment.floor}-${comment.endFloor}F" else "${comment.floor}F"
    if (isBlocked && !isPeeked) {
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(6.dp))
                .background(Theme.surface.copy(alpha = 0.7f))
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(floorLabel, fontSize = 11.sp, color = Theme.muted)
            Text("This comment is blocked", Modifier.weight(1f), fontSize = 12.sp, color = Theme.muted)
            Text("Show", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.accent, modifier = Modifier.clickable { onTogglePeek(comment.floor) })
            if (canBlock) {
                Text("Unblock", fontSize = 12.sp, color = Theme.muted, modifier = Modifier.clickable { onToggleBlock(comment.userId, false) })
            }
        }
        return
    }

    val tagColor = when (comment.tag) {
        "推" -> PttColors.warmFg
        "噓" -> PttColors.boomFg
        else -> PttColors.hotFg
    }
    val relTime = remember(comment.time, card.createdAt) {
        dev.notesapp.core.FeedDisplay.formatPttCommentTime(comment.time, postCreatedAt = card.createdAt)
    }
    var menuOpen by remember(comment.floor) { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(6.dp))
            .background(
                when {
                    isHighlighted -> Theme.accentSoft
                    isOp -> Theme.accentSoft.copy(alpha = 0.65f)
                    else -> Theme.surface.copy(alpha = 0.75f)
                },
            )
            .then(if (isHighlighted) Modifier.border(1.dp, Theme.accent, RoundedCornerShape(6.dp)) else Modifier)
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(floorLabel, fontSize = 11.sp, color = Theme.muted)
            Text(comment.tag, fontSize = 12.5.sp, fontWeight = FontWeight.Bold, color = tagColor)
            Text(
                text = comment.userId,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.SemiBold,
                color = PttColors.userFg,
                modifier = Modifier.clickable { onToggleHighlight(comment.userId) },
            )
            if (isOp) {
                Text(
                    text = "原PO",
                    fontSize = 10.sp,
                    fontWeight = FontWeight.Bold,
                    color = Theme.accent,
                    modifier = Modifier
                        .clip(RoundedCornerShape(4.dp))
                        .background(Theme.accentSoft)
                        .padding(horizontal = 4.dp, vertical = 1.dp),
                )
            }
            Spacer(Modifier.weight(1f))
            if (relTime.label.isNotEmpty()) {
                Text(relTime.label, fontSize = 11.sp, color = Theme.muted)
            }
            if (isBlocked) {
                Text("Hide", fontSize = 11.5.sp, color = Theme.accent, modifier = Modifier.clickable { onTogglePeek(comment.floor) })
            }
            androidx.compose.foundation.layout.Box {
                Text(
                    "⋯",
                    fontSize = 14.sp,
                    color = Theme.muted,
                    modifier = Modifier.clickable { menuOpen = true }.padding(horizontal = 2.dp),
                )
                androidx.compose.material3.DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }, containerColor = Theme.raised) {
                    androidx.compose.material3.DropdownMenuItem(
                        text = { Text(if (isHighlighted) "Remove highlight" else "Highlight ${comment.userId}") },
                        onClick = { menuOpen = false; onToggleHighlight(comment.userId) },
                    )
                    androidx.compose.material3.DropdownMenuItem(
                        text = { Text("Only comments by ${comment.userId}") },
                        onClick = { menuOpen = false; onFocusUser(comment.userId) },
                    )
                    if (canBlock) {
                        androidx.compose.material3.DropdownMenuItem(
                            text = { Text(if (isBlocked) "Unblock ${comment.userId}" else "Block ${comment.userId}", color = if (isBlocked) Theme.text else Theme.alert) },
                            onClick = { menuOpen = false; onToggleBlock(comment.userId, !isBlocked) },
                        )
                    }
                }
            }
        }
        CommentBodyWithMedia(
            content = comment.content,
            postCreatedAt = card.createdAt,
            allowShortMediaPreview = allowShortMediaPreview,
            allowImageProxy = allowShortMediaPreview,
            showImages = showImages,
            onOpenImage = onOpenImage,
        )
    }
}

/** Backwards-compatible alias delegating to the full multi-platform `FeedSourcesSection`. */
@Composable
fun PttFeedSourcesSection(vault: Vault) = FeedSourcesSection(vault)
