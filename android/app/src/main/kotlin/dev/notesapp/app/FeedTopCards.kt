package dev.notesapp.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.FeedBoardDiscovery
import dev.notesapp.core.FeedBriefing
import dev.notesapp.core.FeedCheckIn
import dev.notesapp.core.FeedDigest
import dev.notesapp.core.FeedNewsroomMode
import dev.notesapp.core.FeedTasteSuggestion
import dev.notesapp.core.PttFeeds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** What stands above a feed's posts: the morning briefing, a taste check-in, what Explore is, and a board to follow. */
class FeedTopCards(
    val briefing: FeedBriefing?,
    val checkIn: List<FeedTasteSuggestion>,
    val explore: Boolean,
    val board: FeedBoardDiscovery?,
) {
    val any: Boolean get() = briefing != null || checkIn.isNotEmpty() || explore || board != null
}

/** What to show now, and what was put away, for as long as this feed is open. */
class FeedTopCardsState {
    var briefingAway by mutableStateOf(false)
    var boardsAway by mutableStateOf(emptySet<String>())
}

@Composable
fun rememberFeedTopCards(
    state: FeedTopCardsState,
    vaultId: String?,
    mode: FeedNewsroomMode,
    topic: String?,
    cards: List<Card>,
): FeedTopCards {
    val model = LocalModel.current
    val account = model.accountId
    val revision = FeedInteractionsStore.version
    val forYou = mode == FeedNewsroomMode.FOR_YOU
    // What was learned, and why a board is suggested, don't say from which space.
    val someLocked = model.vaults.any { it.isFeedSpace && it.id in model.lockedVaults }
    val checkIn = remember(revision, account, forYou, model.viewOnly, someLocked, cards) {
        val profile = FeedInteractionsStore.serverProfileOf(account)
        if (!forYou || model.viewOnly || profile == null) return@remember emptyList()
        val labels = HashMap<String, String>()
        for (ai in FeedInteractionsStore.cardAiSnapshot(account).values) {
            for (label in ai.labels) labels.putIfAbsent(FeedDigest.feedLabelKey(label), label)
        }
        val authors = if (someLocked) cards.mapTo(HashSet()) { FeedDigest.feedAuthorKey(it.feed?.author ?: it.feed?.source) } else emptySet()
        val sources = if (someLocked) cards.mapTo(HashSet()) { FeedDigest.feedSourceKey(it.feed) } else emptySet()
        FeedCheckIn.suggestions(profile, labels, System.currentTimeMillis()) {
            !someLocked || when (it.bucket) {
                FeedTasteSuggestion.Bucket.labelWeights -> it.key in labels
                FeedTasteSuggestion.Bucket.authorWeights -> it.key in authors
                FeedTasteSuggestion.Bucket.sourceWeights -> it.key in sources
                FeedTasteSuggestion.Bucket.kindWeights -> true
            }
        }
    }
    return remember(revision, account, vaultId, mode, topic, checkIn, someLocked, model.viewOnly, state.briefingAway, state.boardsAway) {
        val briefing = FeedInteractionsStore.latestMorningBriefingOf(account)
            ?.takeIf { forYou && vaultId == null && !model.viewOnly && !state.briefingAway && FeedInteractionsStore.aiAvailableOf(account) }
        val board = FeedInteractionsStore.discoveriesOf(account, vaultId)
            .firstOrNull { it.board !in state.boardsAway }
            ?.takeIf { !model.viewOnly && topic == null && (forYou || mode == FeedNewsroomMode.EXPLORE) }
            ?.let { if (someLocked) it.copy(reason = FeedCheckIn.REASON_WITHOUT_TOPICS) else it }
        FeedTopCards(briefing, checkIn, explore = mode == FeedNewsroomMode.EXPLORE, board)
    }
}

/** Why the summaries aren't there, above the posts. */
@Composable
fun FeedLoadFailure(reason: String, onRetry: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        Modifier.fillMaxWidth().padding(vertical = 4.dp).background(Theme.accent.copy(alpha = 0.07f), shape)
            .border(1.dp, Theme.accent.copy(alpha = 0.3f), shape).padding(start = 14.dp, end = 4.dp),
        Arrangement.spacedBy(8.dp), Alignment.CenterVertically,
    ) {
        Text(reason, Modifier.weight(1f), color = Theme.alert, fontSize = 13.sp)
        TextButton(onClick = onRetry) { Text("Retry") }
    }
}

@Composable
fun FeedTopCardsView(shown: FeedTopCards, state: FeedTopCardsState, vaultId: String?, cards: List<Card>, onReadBriefing: () -> Unit) {
    if (!shown.any) return
    Column(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        shown.briefing?.let { MorningBriefingCard(it, onReadBriefing) { state.briefingAway = true } }
        if (shown.checkIn.isNotEmpty()) TasteCheckInCard(shown.checkIn) {
            // The briefing was written for what they liked before.
            state.briefingAway = true
        }
        if (shown.explore) FeedExploreBanner()
        shown.board?.let { board -> BoardCard(board, vaultId, cards) { state.boardsAway += board.board } }
    }
}

@Composable
private fun TopCard(label: String, tint: Float, line: Float, content: @Composable ColumnScope.() -> Unit) {
    val shape = RoundedCornerShape(13.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(if (tint > 0f) Theme.accent.copy(alpha = tint).compositeOver(Theme.surface) else Theme.sunken)
            .border(1.dp, if (line > 0f) Theme.accent.copy(alpha = line).compositeOver(Theme.line) else Theme.line, shape)
            .semantics { contentDescription = label }
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
        content = content,
    )
}

@Composable
private fun CardButton(label: String, primary: Boolean = false, enabled: Boolean = true, description: String? = null, onClick: () -> Unit) {
    Text(
        label,
        Modifier
            .clip(RoundedCornerShape(10.dp))
            .background(if (primary) Theme.accent.copy(alpha = if (enabled) 1f else 0.5f) else Color.Transparent)
            .clickable(enabled = enabled, onClick = onClick)
            .then(if (description != null) Modifier.semantics { contentDescription = description } else Modifier)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        fontSize = 13.sp,
        fontWeight = FontWeight.SemiBold,
        color = if (primary) Theme.onAccent else Theme.muted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

@Composable
private fun MorningBriefingCard(briefing: FeedBriefing, onRead: () -> Unit, onAway: () -> Unit) {
    TopCard("Morning briefing ready", tint = 0.09f, line = 0.45f) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text("MORNING BRIEFING READY", fontSize = 11.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.4.sp, color = Theme.accent)
            Text(briefing.headline, fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            CardButton("Read briefing →", primary = true, onClick = onRead)
            CardButton("×", description = "Dismiss morning briefing banner", onClick = onAway)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TasteCheckInCard(suggestions: List<FeedTasteSuggestion>, onApplied: () -> Unit) {
    val model = LocalModel.current
    var saving by remember { mutableStateOf(false) }

    /** Saves [picked], or puts the check-in off for a week when there are none. */
    fun save(picked: List<FeedTasteSuggestion>, done: Boolean) {
        val account = model.accountId
        val current = FeedInteractionsStore.serverProfileOf(account) ?: return
        if (saving) return
        val lockedBefore = model.lockedVaults
        saving = true
        model.scope.launch {
            try {
                val saved = model.api.saveFeedTasteProfile(FeedCheckIn.patch(current, picked, done)).profile
                if (model.accountId != account) return@launch
                FeedAutoSummarizeCache.updatePrefs(account, saved)
                FeedInteractionsStore.updateProfile(account, saved, explicit = picked.isNotEmpty())
                if (picked.isNotEmpty()) onApplied()
                val said = when (picked.size) {
                    0 -> "Taste check-in snoozed for 7 days"
                    1 -> "Locked in ${if (picked[0].isBoost) "boost" else "less"} for ${picked[0].display}"
                    else -> "Applied ${picked.size} taste check-in preferences"
                }
                // It may name something of a space locked meanwhile.
                if (picked.size != 1 || lockedBefore.containsAll(model.lockedVaults)) model.say(said)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val fallback = if (picked.isEmpty()) "Could not dismiss check-in." else "Could not apply taste check-in."
                if (model.accountId == account) model.say(PttFeeds.friendlyError(e, fallback))
            } finally {
                saving = false
            }
        }
    }

    TopCard("Taste check-in suggestions", tint = 0f, line = 0f) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text("Taste check-in", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
            Text(
                "Based on your recent pins, opens, and votes — lock any of these into your permanent algorithm?",
                fontSize = 13.sp, lineHeight = 18.sp, color = Theme.muted,
            )
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (s in suggestions) {
                val tint = if (s.isBoost) Theme.accent else Theme.alert
                Row(
                    Modifier
                        .widthIn(max = 320.dp)
                        .clip(RoundedCornerShape(50))
                        .background(Theme.surface)
                        .border(1.dp, tint.copy(alpha = 0.5f), RoundedCornerShape(50))
                        .clickable(enabled = !saving, onClickLabel = s.reason) { save(listOf(s), done = suggestions.size == 1) }
                        .padding(horizontal = 11.dp, vertical = 7.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "${if (s.isBoost) "Boost" else "Less"} ${s.display}", Modifier.weight(1f, fill = false),
                        fontSize = 12.sp, fontWeight = FontWeight.Medium, color = tint, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    Text(if (s.isBoost) "+2" else "-2", fontSize = 11.sp, fontWeight = FontWeight.Bold, color = tint)
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            CardButton("Apply all", primary = true, enabled = !saving) { save(suggestions, done = true) }
            CardButton("Not now", enabled = !saving) { save(emptyList(), done = true) }
        }
    }
}

@Composable
private fun BoardCard(board: FeedBoardDiscovery, vaultId: String?, cards: List<Card>, onAway: () -> Unit) {
    val model = LocalModel.current
    val uriHandler = LocalUriHandler.current
    var following by remember(board.board) { mutableStateOf(false) }

    fun follow() {
        val withPtt = cards.filter { it.feed?.platform == "ptt" }.map { it.vaultId }.distinct()
        val into = FeedCheckIn.followIn(model.vaults, vaultId, model.lockedVaults, withPtt)
        if (into == null) {
            model.say("Open or create a PTT Space first to follow this board.")
            return
        }
        val account = model.accountId
        following = true
        model.scope.launch {
            try {
                val imported = model.api.createPttBoardFeed(into.id, board.board).imported ?: 0
                if (model.accountId != account) return@launch
                FeedInteractionsStore.forgetDiscovery(account, board.board)
                model.sync?.sync()
                if (into.id !in model.lockedVaults) {
                    model.say("Following PTT ${board.board} in “${into.name}”" + if (imported > 0) " · $imported posts imported" else "")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (model.accountId == account) model.say(PttFeeds.friendlyError(e, "Could not follow PTT ${board.board}."))
            } finally {
                following = false
            }
        }
    }

    TopCard("Discover boards", tint = 0.06f, line = 0.32f) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text("Discover a board you might like", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
            Text(board.reason, fontSize = 13.sp, lineHeight = 18.sp, color = Theme.muted)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            CardButton(if (following) "Following…" else "+ Follow ${board.label}", primary = true, enabled = !following, onClick = ::follow)
            CardButton("Dismiss", onClick = onAway)
        }
        if (board.samplePosts.isNotEmpty()) {
            HorizontalDivider(color = Theme.line)
            Column {
                for (post in board.samplePosts) {
                    val open = PttFeeds.safeHttpUrl(post.url)
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = 32.dp)
                            .then(if (open != null) Modifier.clickable { runCatching { uriHandler.openUri(open) } } else Modifier)
                            .padding(vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (post.pushLabel.isNotEmpty()) {
                            Text(post.pushLabel, fontSize = 11.5.sp, lineHeight = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent)
                        }
                        Text(post.title, fontSize = 13.sp, lineHeight = 18.sp, color = Theme.text)
                    }
                }
            }
        }
    }
}
