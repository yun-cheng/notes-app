package dev.notesapp.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.CardType
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.PttPushTone
import dev.notesapp.core.Vault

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
        fontSize = 11.sp, lineHeight = 15.sp,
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
            fontSize = 11.sp, lineHeight = 15.sp,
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
                    fontSize = 11.sp, lineHeight = 15.sp,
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

/** Opens a PTT post's comments inside its bubble, in a space that isn't a feed. */
@Composable
fun PttBubbleCommentsToggle(card: Card) {
    val feed = card.feed ?: return
    if (!feed.isPttArticle || card.deleted || card.seq <= 0L) return
    var open by remember(card.id) { mutableStateOf(false) }
    val count = feed.pttCommentCount

    Column(Modifier.padding(top = 6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            text = when {
                open -> "Hide comments"
                count != null && count > 0 -> "Comments ($count)"
                else -> "Show comments"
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
            val model = LocalModel.current
            val cardVault = model.vault(card.vaultId)
            val allowPreview = !model.viewOnly && cardVault != null && !cardVault.isEncrypted && !cardVault.isWithheld
            PttCommentsSection(card = card, compact = true, allowShortMediaPreview = allowPreview)
        }
    }
}

/** The other posts of a PTT thread (`Re:` and `Fw:`) in the same space and board. */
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
            text = "Related posts (${currentIdx + 1}/${siblings.size}) ${if (open) "▴" else "▾"}",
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
                            Text("Current", fontSize = 10.5.sp, fontWeight = FontWeight.Medium, color = Theme.muted)
                        }
                    }
                }
            }
        }
    }
}

/** Backwards-compatible alias delegating to the full multi-platform `FeedSourcesSection`. */
@Composable
fun PttFeedSourcesSection(vault: Vault) = FeedSourcesSection(vault)
