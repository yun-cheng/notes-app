package dev.notesapp.app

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
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.Card
import dev.notesapp.core.FeedAskResponse
import dev.notesapp.core.FeedBriefing
import dev.notesapp.core.FeedDigest
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.TranslationCore
import dev.notesapp.core.Vault
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * Interactive Newsroom sheet matching Web's `FeedNewsroom.tsx` Briefing & Ask My Feed:
 * - On-demand AI Briefing (`POST /api/feeds/briefing`) with `24h` / `7d` / `30d` window chips,
 *   local Trend Radar (`FeedDigest.computeLabelTrends`), clickable `#label` topic filters,
 *   clickable source post citations, and `latestMorningBriefing` cache reuse.
 * - Ask My Feed (`POST /api/feeds/ask`) with monotonic stale-response protection, clickable
 *   citations (marking cards engaged before opening), and strict E2EE / locked / Cloud-AI fail-closed guards.
 * - With no [vault], over all feeds: it may be about the PIN and hidden ones unlocked now, so it goes as one is locked.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedNewsroomSheet(
    vault: Vault?,
    cards: List<Card>,
    initialWindowKey: String = "7d",
    initialLabel: String? = null,
    onDismiss: () -> Unit,
    onOpenCard: (String) -> Unit,
    onFilterLabel: (String) -> Unit,
) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val accountId = model.accountId
    val interactRev = FeedInteractionsStore.version
    val aiAvailable = remember(accountId, interactRev) { FeedInteractionsStore.aiAvailableOf(accountId) }
    val profile = remember(accountId, interactRev) { FeedInteractionsStore.profileOf(accountId) }
    val cardAiById = remember(accountId, interactRev) { FeedInteractionsStore.cardAiSnapshot(accountId) }
    val morningBriefing = remember(accountId, interactRev) { FeedInteractionsStore.latestMorningBriefingOf(accountId) }

    val aiFeeds = model.vaults.filter { it.isFeedSpace && model.mayUseFeedAi(it.id) }
    val cloudAiAllowed = !model.viewOnly && if (vault != null) model.mayUseFeedAi(vault.id) else aiFeeds.isNotEmpty()
    /** What a briefing over all feeds may be about: it's asked for again as this changes. */
    val feedScope = if (vault != null) emptyList() else aiFeeds.map { it.id to it.isOpenToFeedAi }
    val cardById = remember(cards) { cards.associateBy { it.id } }
    // Over all feeds the language is the account's or the phone's, as the morning briefing's is, whatever they're of.
    val platforms = remember(cards, vault == null) {
        if (vault == null) emptyList() else cards.mapNotNull { it.feed?.platform?.trim()?.lowercase()?.takeIf(String::isNotEmpty) }.distinct()
    }
    val effectiveLang = remember(vault?.chat?.feed?.summaryLang, profile.lang, platforms) {
        FeedDigest.resolveFeedSpaceDefaultLang(
            spaceSummaryLang = vault?.chat?.feed?.summaryLang,
            profileLang = profile.lang,
            deviceLang = FeedAutoSummarizeCache.canonicalDeviceLang(),
            platforms = platforms,
        )
    }

    var windowKey by remember(vault?.id) { mutableStateOf(initialWindowKey) }
    var selectedLabel by remember(vault?.id) { mutableStateOf(initialLabel?.trim()?.takeIf { it.isNotEmpty() }) }
    var briefing by remember(vault?.id) { mutableStateOf<FeedBriefing?>(null) }
    var briefingLoading by remember(vault?.id) { mutableStateOf(false) }
    var briefingError by remember(vault?.id) { mutableStateOf<String?>(null) }
    var briefingReqSeq by remember(vault?.id) { mutableIntStateOf(0) }

    var question by remember(vault?.id) { mutableStateOf("") }
    var askResult by remember(vault?.id) { mutableStateOf<FeedAskResponse?>(null) }
    var askLoading by remember(vault?.id) { mutableStateOf(false) }
    var askError by remember(vault?.id) { mutableStateOf<String?>(null) }
    var askReqSeq by remember(vault?.id) { mutableIntStateOf(0) }

    val trends = remember(cards, cardAiById) {
        FeedDigest.computeLabelTrends(cards, cardAiById, maxTrends = 8)
    }

    fun loadBriefing(force: Boolean) {
        if (!cloudAiAllowed || cards.isEmpty()) return
        // The morning briefing is over all feeds but the PIN and hidden ones, so it's only used there while none is unlocked.
        val morningFits = vault == null && aiFeeds.all { it.isOpenToFeedAi }
        if (!force && windowKey == "24h" && selectedLabel == null && morningBriefing != null && morningFits &&
            (morningBriefing.lang.isBlank() || TranslationCore.sameLanguageCode(morningBriefing.lang, effectiveLang))
        ) {
            briefingReqSeq++
            briefingLoading = false
            briefing = morningBriefing
            briefingError = null
            return
        }
        val seq = ++briefingReqSeq
        val targetAcc = accountId
        val targetVaultId = vault?.id
        val targetWin = windowKey
        val targetLabel = selectedLabel
        val targetLang = effectiveLang
        briefingLoading = true
        briefingError = null
        scope.launch {
            try {
                val res = model.api.fetchFeedBriefing(
                    windowKey = targetWin,
                    label = targetLabel,
                    vaultId = targetVaultId,
                    lang = targetLang,
                    force = force,
                    privateSpaces = if (targetVaultId == null) model.unlockedPrivateFeeds else emptyList(),
                )
                if (seq == briefingReqSeq && model.accountId == targetAcc) {
                    briefing = res.briefing
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (seq == briefingReqSeq && model.accountId == targetAcc) {
                    briefingError = PttFeeds.friendlyError(e, "Could not load AI briefing.")
                }
            } finally {
                if (seq == briefingReqSeq && model.accountId == targetAcc) briefingLoading = false
            }
        }
    }

    fun submitAsk() {
        val q = question.trim()
        if (!cloudAiAllowed || askLoading || q.length < 2) return
        val seq = ++askReqSeq
        val targetAcc = accountId
        val targetVaultId = vault?.id
        val targetWin = windowKey
        val targetLabel = selectedLabel
        val targetLang = effectiveLang
        askLoading = true
        askError = null
        scope.launch {
            try {
                val res = model.api.askFeed(
                    question = q,
                    windowKey = targetWin,
                    label = targetLabel,
                    vaultId = targetVaultId,
                    lang = targetLang,
                    privateSpaces = if (targetVaultId == null) model.unlockedPrivateFeeds else emptyList(),
                )
                if (seq == askReqSeq && model.accountId == targetAcc) {
                    askResult = res
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (seq == askReqSeq && model.accountId == targetAcc) {
                    askError = PttFeeds.friendlyError(e, "Could not answer that question right now; try again.")
                }
            } finally {
                if (seq == askReqSeq && model.accountId == targetAcc) askLoading = false
            }
        }
    }

    // The topic picked may be from a feed that has just been locked.
    var feedsBefore by remember(vault?.id) { mutableStateOf(feedScope) }
    LaunchedEffect(feedScope) {
        if (!feedScope.map { it.first }.containsAll(feedsBefore.map { it.first })) selectedLabel = null
        feedsBefore = feedScope
    }

    // Clear stale Ask & Briefing state and auto-load briefing whenever vault, window, language, topic label or, over all
    // feeds, which of them may be used changes.
    LaunchedEffect(vault?.id, windowKey, selectedLabel, cloudAiAllowed, effectiveLang, cards.isNotEmpty(), feedScope) {
        askReqSeq++
        askResult = null
        askError = null
        askLoading = false
        briefingReqSeq++
        briefing = null
        briefingError = null
        briefingLoading = false
        if (cloudAiAllowed && cards.isNotEmpty()) {
            loadBriefing(force = false)
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        SyncDialogSystemBars()
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 20.dp)
                .navigationBarsPadding()
                .imePadding(),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = Theme.surface,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 720.dp)
                    .border(1.dp, Theme.line, RoundedCornerShape(16.dp)),
            ) {
                Column(Modifier.fillMaxWidth()) {
                    // Header
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(start = 16.dp, end = 8.dp, top = 12.dp, bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Outlined.AutoAwesome, null, Modifier.size(18.dp), tint = Theme.accent)
                        Column(Modifier.weight(1f)) {
                            Text("Briefing & Trends", fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                            vault?.name?.takeIf { it.isNotBlank() }?.let {
                                Text(it, fontSize = 12.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                        IconButton(onClick = onDismiss) {
                            Icon(Icons.Outlined.Close, "Close", tint = Theme.muted)
                        }
                    }
                    HorizontalDivider(color = Theme.line)

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        // Window period selector + Refresh
                        val windows = listOf("24h" to "Last 24h", "7d" to "Last 7 days", "30d" to "Overall (30d)")
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                            itemVerticalAlignment = Alignment.CenterVertically,
                        ) {
                            for ((wk, label) in windows) {
                                val active = windowKey == wk
                                Text(
                                    text = label,
                                    fontSize = 12.sp,
                                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                    color = if (active) Theme.accent else Theme.muted,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(if (active) Theme.accentSoft else Theme.sunken)
                                        .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                        .clickable { windowKey = wk }
                                        .padding(horizontal = 10.dp, vertical = 5.dp),
                                )
                            }
                            selectedLabel?.let { lbl ->
                                Row(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(Theme.accentSoft)
                                        .border(1.dp, Theme.accent, RoundedCornerShape(999.dp))
                                        .clickable { selectedLabel = null }
                                        .padding(horizontal = 9.dp, vertical = 5.dp),
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text("Topic: #$lbl", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent)
                                    Icon(Icons.Outlined.Close, "Clear topic", Modifier.size(13.dp), tint = Theme.accent)
                                }
                            }
                            if (cloudAiAllowed && cards.isNotEmpty()) {
                                Row(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(Theme.sunken)
                                        .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
                                        .clickable(enabled = !briefingLoading) { loadBriefing(force = true) }
                                        .padding(horizontal = 9.dp, vertical = 5.dp),
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Icon(Icons.Outlined.Refresh, null, Modifier.size(13.dp), tint = Theme.text)
                                    Text(
                                        if (briefingLoading) "Refreshing…" else "Refresh summary",
                                        fontSize = 12.sp,
                                        color = Theme.text,
                                    )
                                }
                            }
                        }

                        // Local Trend Radar
                        if (trends.isNotEmpty()) {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text("Trend Radar", fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    for (t in trends) {
                                        val active = selectedLabel.equals(t.label, ignoreCase = true)
                                        val pct = t.changePct
                                        val badge = when {
                                            pct == null -> "NEW"
                                            pct >= 50 -> "↑ +${pct}%"
                                            pct > 0 -> "↗ +${pct}%"
                                            pct < -20 -> "↘ ${pct}%"
                                            else -> "${t.recentCount}"
                                        }
                                        Row(
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(10.dp))
                                                .background(if (active) Theme.accentSoft else Theme.sunken)
                                                .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(10.dp))
                                                .clickable {
                                                    selectedLabel = if (active) null else t.label
                                                }
                                                .padding(horizontal = 9.dp, vertical = 5.dp),
                                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            Text("#${t.label}", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                                            Text(badge, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent)
                                        }
                                    }
                                }
                            }
                        }

                        // Ask My Feed
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(Theme.sunken)
                                .border(1.dp, Theme.line, RoundedCornerShape(12.dp))
                                .padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text("Ask My Feed", fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                            if (model.viewOnly) {
                                Text("Read-only mode — Ask My Feed Q&A is disabled.", fontSize = 12.5.sp, color = Theme.muted)
                            } else if (!cloudAiAllowed) {
                                Text(
                                    "Ask My Feed Q&A is paused because cloud AI is disabled for this space.",
                                    fontSize = 12.5.sp,
                                    color = Theme.muted,
                                )
                            } else {
                                val placeholder = selectedLabel?.let { "Ask anything about #$it in your feeds…" }
                                    ?: "Ask your feed (e.g. \"What did people say about AI this week?\")"
                                Row(
                                    Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .weight(1f)
                                            .clip(RoundedCornerShape(10.dp))
                                            .background(Theme.surface)
                                            .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                                            .padding(horizontal = 10.dp, vertical = 8.dp),
                                    ) {
                                        if (question.isEmpty()) {
                                            Text(placeholder, fontSize = 13.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        }
                                        BasicTextField(
                                            value = question,
                                            onValueChange = { question = it.take(500) },
                                            textStyle = TextStyle(color = Theme.text, fontSize = 13.5.sp),
                                            cursorBrush = SolidColor(Theme.accent),
                                            singleLine = true,
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .semantics { contentDescription = "Ask My Feed question" },
                                        )
                                    }
                                    Button(
                                        onClick = { submitAsk() },
                                        enabled = !askLoading && question.trim().length >= 2,
                                    ) {
                                        Text(if (askLoading) "Thinking…" else "Ask", fontSize = 13.sp)
                                    }
                                }
                                askError?.let { Text(it, fontSize = 12.5.sp, color = Theme.alert) }
                                askResult?.let { res ->
                                    Column(
                                        Modifier
                                            .fillMaxWidth()
                                            .clip(RoundedCornerShape(10.dp))
                                            .background(Theme.surface)
                                            .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                                            .padding(10.dp),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        SelectionContainer {
                                            Text(res.answer, fontSize = 13.5.sp, lineHeight = 20.sp, color = Theme.text)
                                        }
                                        val validCitations = res.citations.mapNotNull { cit ->
                                            cardById[cit.cardId]?.let { c -> c to cit }
                                        }
                                        if (validCitations.isNotEmpty()) {
                                            FlowRow(
                                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                                verticalArrangement = Arrangement.spacedBy(6.dp),
                                            ) {
                                                for ((citedCard, cit) in validCitations) {
                                                    val srcName = citedCard.feed?.author?.takeIf { it.isNotBlank() }
                                                        ?: citedCard.displayTitle.ifBlank { "Source" }
                                                    val notePart = cit.note.trim().take(48)
                                                    val chipLabel = if (notePart.isNotEmpty()) "$srcName — $notePart" else srcName
                                                    Row(
                                                        modifier = Modifier
                                                            .clip(RoundedCornerShape(999.dp))
                                                            .background(Theme.accentSoft)
                                                            .clickable {
                                                                FeedSignalCollector.markEngaged(accountId, citedCard.id)
                                                                onDismiss()
                                                                onOpenCard(citedCard.id)
                                                            }
                                                            .padding(horizontal = 9.dp, vertical = 4.dp),
                                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                                        verticalAlignment = Alignment.CenterVertically,
                                                    ) {
                                                        Text(
                                                            chipLabel,
                                                            fontSize = 12.sp,
                                                            color = Theme.accent,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                        )
                                                        Icon(Icons.AutoMirrored.Outlined.OpenInNew, null, Modifier.size(12.dp), tint = Theme.accent)
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // On-Demand AI Briefing Card
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(Theme.sunken)
                                .border(1.dp, Theme.line, RoundedCornerShape(12.dp))
                                .padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text("AI Briefing", fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                            when {
                                model.viewOnly -> {
                                    Text("Read-only mode — AI Briefing is disabled.", fontSize = 12.5.sp, color = Theme.muted)
                                }
                                !cloudAiAllowed -> {
                                    Text(
                                        "AI Briefing is paused because cloud AI is disabled or this space is private/encrypted.",
                                        fontSize = 12.5.sp,
                                        color = Theme.muted,
                                    )
                                }
                                cards.isEmpty() -> {
                                    Text("No feed posts in this space yet.", fontSize = 12.5.sp, color = Theme.muted)
                                }
                                briefingLoading && briefing == null -> {
                                    Text("Synthesizing briefing…", fontSize = 13.sp, color = Theme.muted)
                                }
                                briefingError != null && briefing == null -> {
                                    Text(briefingError!!, fontSize = 12.5.sp, color = Theme.alert)
                                    OutlinedButton(onClick = { loadBriefing(force = false) }) {
                                        Text("Try again")
                                    }
                                }
                                briefing != null -> {
                                    val b = briefing!!
                                    briefingError?.let { err ->
                                        Text(err, fontSize = 12.5.sp, color = Theme.alert)
                                    }
                                    if (b.headline.isNotBlank()) {
                                        Text(b.headline, fontSize = 15.5.sp, fontWeight = FontWeight.Bold, color = Theme.text)
                                    }
                                    val meta = buildString {
                                        append("${b.cardCount} ")
                                        append(if (b.cardCount == 1) "post" else "posts")
                                        append(" analyzed")
                                        if (b.cached) append(" · cached")
                                    }
                                    Text(meta, fontSize = 11.5.sp, color = Theme.muted)
                                    if (b.summary.isNotBlank()) {
                                        SelectionContainer {
                                            Text(b.summary, fontSize = 13.5.sp, lineHeight = 20.sp, color = Theme.text)
                                        }
                                    }
                                    for (hl in b.highlights) {
                                        Column(
                                            Modifier
                                                .fillMaxWidth()
                                                .clip(RoundedCornerShape(10.dp))
                                                .background(Theme.surface)
                                                .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                                                .padding(10.dp),
                                            verticalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            if (hl.title.isNotBlank()) {
                                                Text(hl.title, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                                            }
                                            if (hl.labels.isNotEmpty()) {
                                                FlowRow(
                                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                                ) {
                                                    for (lbl in hl.labels) {
                                                        Text(
                                                            "#$lbl",
                                                            fontSize = 11.5.sp,
                                                            color = Theme.accent,
                                                            modifier = Modifier
                                                                .clip(RoundedCornerShape(999.dp))
                                                                .background(Theme.accentSoft)
                                                                .clickable {
                                                                    onDismiss()
                                                                    onFilterLabel(lbl)
                                                                }
                                                                .padding(horizontal = 7.dp, vertical = 2.dp),
                                                        )
                                                    }
                                                }
                                            }
                                            if (hl.summary.isNotBlank()) {
                                                Text(hl.summary, fontSize = 13.sp, lineHeight = 19.sp, color = Theme.text)
                                            }
                                            val sourceCards = hl.cardIds.mapNotNull { cardById[it] }
                                            if (sourceCards.isNotEmpty()) {
                                                FlowRow(
                                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                                ) {
                                                    for (sc in sourceCards) {
                                                        val label = sc.feed?.author?.takeIf { it.isNotBlank() }
                                                            ?: sc.displayTitle.ifBlank { "View source" }
                                                        Text(
                                                            text = "$label ↗",
                                                            fontSize = 12.sp,
                                                            fontWeight = FontWeight.Medium,
                                                            color = Theme.accent,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                            modifier = Modifier
                                                                .clip(RoundedCornerShape(999.dp))
                                                                .background(Theme.accentSoft)
                                                                .clickable {
                                                                    FeedSignalCollector.markEngaged(accountId, sc.id)
                                                                    onDismiss()
                                                                    onOpenCard(sc.id)
                                                                }
                                                                .padding(horizontal = 8.dp, vertical = 3.dp),
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    if (b.contrarian.isNotBlank()) {
                                        Column(
                                            Modifier
                                                .fillMaxWidth()
                                                .clip(RoundedCornerShape(10.dp))
                                                .background(Theme.accentSoft.copy(alpha = 0.45f))
                                                .border(1.dp, Theme.accent.copy(alpha = 0.35f), RoundedCornerShape(10.dp))
                                                .padding(10.dp),
                                            verticalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            Text(
                                                "Different angle / contrarian take",
                                                fontSize = 12.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                color = Theme.accent,
                                            )
                                            Text(b.contrarian, fontSize = 13.sp, lineHeight = 19.sp, color = Theme.text)
                                        }
                                    }
                                }
                                !aiAvailable -> {
                                    Text(
                                        "AI Briefing becomes available once Cloudflare Workers AI is configured.",
                                        fontSize = 12.5.sp,
                                        color = Theme.muted,
                                    )
                                }
                            }
                            Spacer(Modifier.height(2.dp))
                        }
                    }
                }
            }
        }
    }
}
