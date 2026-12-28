package dev.notesapp.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Comment
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.PttCommentsSummaryResponse
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.SpaceFeedSettings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Comment summaries made while the app is open, so one made in the list or on the post's page shows in both. */
class FeedCommentSummaries {
    private class Kept(val vaultId: String, val langKey: String, val summary: PttCommentsSummaryResponse)

    private val kept = mutableStateMapOf<String, Kept>()

    fun of(cardId: String, langKey: String): PttCommentsSummaryResponse? = kept[cardId]?.takeIf { it.langKey == langKey }?.summary

    fun put(card: Card, langKey: String, summary: PttCommentsSummaryResponse) {
        kept[card.id] = Kept(card.vaultId, langKey, summary)
    }

    fun drop(cardId: String) {
        kept.remove(cardId)
    }

    fun dropVaults(vaultIds: Set<String>) {
        kept.entries.filter { it.value.vaultId in vaultIds }.forEach { kept.remove(it.key) }
    }

    fun clear() = kept.clear()

    companion object {
        /** The languages a summary was made for: another space or account language needs a new one. */
        fun langKey(spaceLang: String?, profileLang: String?): String =
            "${SpaceFeedSettings.canonicalFeedLang(spaceLang)}|${SpaceFeedSettings.canonicalFeedLang(profileLang)}"
    }
}

/** Summarize comments, in a post's opened summary in the feed. Show it only where Cloud AI is allowed. */
@Composable
fun FeedCardCommentSummary(card: Card, spaceSummaryLang: String?, onOpenComments: () -> Unit) {
    val feed = card.feed ?: return
    val model = LocalModel.current
    val langKey = FeedCommentSummaries.langKey(spaceSummaryLang, rememberFeedAutoSummarizePrefs(true)?.lang)
    var busy by remember(card.id) { mutableStateOf(false) }
    var none by remember(card.id) { mutableStateOf(false) }
    var error by remember(card.id) { mutableStateOf<String?>(null) }

    val summary = model.commentSummaries.of(card.id, langKey)
    if (summary != null) {
        Column(
            Modifier.semantics { contentDescription = "AI comment summary" },
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text("Comments (${summary.commentCount})", fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
            FeedCommentSummaryText(summary)
        }
        return
    }
    // Dcard's comments come with the post as it's opened, so there's nothing to summarize before that.
    if (feed.isDcardArticle && feed.dcardComments.isEmpty()) {
        SummaryAction("Open post to load comments", Icons.AutoMirrored.Outlined.Comment, onClick = onOpenComments)
        return
    }

    fun summarize() {
        val accId = model.accountId
        val api = model.api
        fun allowed() = model.accountId == accId && !model.viewOnly && card.vaultId !in model.lockedVaults &&
            model.vault(card.vaultId)?.allowsOpenCloudAi == true
        if (busy || !allowed()) return
        busy = true
        none = false
        error = null
        // The app's own scope: it's kept even if the summary is closed meanwhile, and there when opened again.
        model.scope.launch {
            try {
                val res = if (feed.isDcardArticle) api.summarizeDcardComments(card.id) else api.summarizePttComments(card.id)
                if (!allowed()) return@launch
                // Nothing to keep: comments may come later, and then it's worth asking again.
                if (res.commentCount == 0) none = true else model.commentSummaries.put(card, langKey, res)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (allowed()) error = PttFeeds.friendlyError(e, "Could not summarize comments.")
            } finally {
                busy = false
            }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        SummaryAction(if (busy) "Summarizing comments…" else "Summarize comments", Icons.Outlined.AutoAwesome, !busy) { summarize() }
        if (none) Text("No comments yet.", fontSize = 12.sp, color = Theme.muted)
        error?.let { Text(it, fontSize = 11.5.sp, color = Theme.alert) }
    }
}

@Composable
private fun SummaryAction(label: String, icon: ImageVector, enabled: Boolean = true, onClick: () -> Unit) {
    val color = if (enabled) Theme.accent else Theme.muted
    Row(
        Modifier.clickable(enabled = enabled, role = Role.Button, onClick = onClick).padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, Modifier.size(13.dp), tint = color)
        Text(label, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = color)
    }
}

/** A comment summary's own words, its points and its other view. */
@Composable
fun FeedCommentSummaryText(summary: PttCommentsSummaryResponse) {
    Text(summary.summary, fontSize = 13.sp, lineHeight = 19.sp, color = Theme.text)
    for (h in summary.highlights) {
        Text("• $h", fontSize = 12.5.sp, lineHeight = 18.sp, color = Theme.text)
    }
    if (summary.contrarian.isNotBlank()) {
        Text("Different angle: ${summary.contrarian}", fontSize = 12.5.sp, lineHeight = 18.sp, color = Theme.muted)
    }
}
