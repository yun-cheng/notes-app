package dev.notesapp.app

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Comment
import androidx.compose.material.icons.automirrored.outlined.Forward
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Block
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.Label
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.ThumbDown
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.notesapp.core.Card
import dev.notesapp.core.CardType
import dev.notesapp.core.DcardComment
import dev.notesapp.core.DcardParser
import dev.notesapp.core.DcardQuotedPost
import dev.notesapp.core.DcardSubComment
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedDisplay
import dev.notesapp.core.FeedLinks
import dev.notesapp.core.ForwardEntry
import dev.notesapp.core.PttCommentsSummaryResponse
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.PttReflow
import dev.notesapp.core.PttStyle
import dev.notesapp.core.PttStyleAttrs
import dev.notesapp.core.ShortMediaLink
import dev.notesapp.core.ShortMediaMatch
import dev.notesapp.core.ShortMediaResolveResponse
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.YouTubeEmbedInfo
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.str
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement

/** Shared password broadcast bus so unlocking one `lurl.cc`/`myppt.cc` link unlocks sibling locked links in the same post. */
private class ShortMediaGroupState {
    var sharedPassword by mutableStateOf<String?>(null)
    var lockedCount by mutableIntStateOf(0)
}

private val LocalShortMediaGroup = androidx.compose.runtime.compositionLocalOf<ShortMediaGroupState?> { null }

/**
 * Full-page Feed Post Detail view (matching Web's `EntrySheet` full-page Feed Post reader):
 * - PTT ANSI text styles + 80-col reflow with `"Original line breaks"` toggle in `⋯`
 * - Interleaved inline images (`http://` -> `/api/fetch-image` fallback), YouTube cards, quoted Dcard posts, `lurl.cc`/`myppt.cc` short-media cards (E2EE fail-closed)
 * - Dcard full comments (OP-pinned -> Popular -> All B1..BN, nested subcomments, author highlight/block + tombstones, AI summary)
 * - PTT merged comments + author highlight/block + series nav
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedPostDetailPage(cardId: String, back: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    val uriHandler = LocalUriHandler.current
    val card = model.card(cardId)

    if (card == null) {
        Column(Modifier.fillMaxSize().background(Theme.bg)) {
            TopBar("Post not found", null, filters = false, eye = false, back = back)
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                Text("This post is no longer available.", color = Theme.muted)
            }
        }
        return
    }

    val feed = card.feed
    val vault = model.vault(card.vaultId)
    val isLocked = vault != null && vault.id in model.lockedVaults
    val isWithheld = vault?.isWithheld == true
    LaunchedEffect(cardId, isLocked, isWithheld) {
        if (!isLocked && !isWithheld) model.markFeedCardRead(cardId)
    }
    if (vault != null && isLocked) {
        if (vault.hidden) {
            LaunchedEffect(isLocked, vault.hidden) { back() }
            Box(Modifier.fillMaxSize().background(Theme.bg))
            return
        }
        Column(Modifier.fillMaxSize().background(Theme.bg)) {
            TopBar(vault.resolveLockedDisplay(true).name, null, filters = false, eye = false, back = back)
            UnlockView(vault, Modifier.weight(1f).navigationBarsPadding().imePadding())
        }
        return
    }
    if (isWithheld) {
        Column(Modifier.fillMaxSize().background(Theme.bg)) {
            TopBar(vault?.name ?: "Space", null, filters = false, eye = false, back = back)
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                Text("This space is waiting for access.", color = Theme.muted)
            }
        }
        return
    }

    val isPtt = feed?.platform.equals("ptt", ignoreCase = true)
    val isDcard = feed?.isDcardArticle == true
    val header = remember(feed, vault?.name, card.title) {
        feed?.let { FeedDisplay.formatFeedHeader(it, currentSpaceName = vault?.name, alwaysShowSource = true, title = card.title) }
    }
    val (_, parsedTitle) = remember(feed, card.title) { FeedDisplay.parseFeedTitle(feed, card.title) }
    val displayTitle = parsedTitle.ifBlank { card.displayTitle }
    val safeUrl = PttFeeds.safeHttpUrl(feed?.url)
    val relTime = remember(card.createdAt) { FeedDisplay.formatRelativeFeedTime(card.createdAt) }
    val commentCount = FeedDisplay.effectiveFeedCommentCount(card, model.liveFeedCommentCounts[card.id])

    var preserveLineBreaks by remember(card.id) { mutableStateOf(false) }
    var menuOpen by remember(card.id) { mutableStateOf(false) }
    var showSaveToSpace by remember(card.id) { mutableStateOf(false) }
    var lightboxUrl by remember(card.id) { mutableStateOf<String?>(null) }
    val saveDestinations = remember(model.vaults, model.lockedVaults) {
        ForwardEntry.destinations(model.vaults, model.lockedVaults)
    }
    val canSaveToSpace = !model.viewOnly && !card.deleted && !card.viewOnce && saveDestinations.isNotEmpty()

    // E2EE / withheld / view-only fail-closed guard for short-media server resolution & cloud AI summaries.
    val allowShortMediaPreview = !model.viewOnly && vault != null && !vault.isEncrypted && !vault.isWithheld
    val allowAvatarProxy = !model.viewOnly && vault != null && model.mayUseFeedAi(vault.id)
    val feedPostAiAllowed = allowAvatarProxy &&
        !card.deleted &&
        !card.archived &&
        !card.template &&
        card.seq > 0L
    val canInteract = FeedInteractionsStore.canInteractWithFeedCard(card, vault, model.viewOnly)
    val spaceSummaryLang = vault?.chat?.feed?.summaryLang
    LaunchedEffect(card.id, model.accountId, canInteract, spaceSummaryLang) {
        if (canInteract) {
            FeedInteractionsStore.ensureHydrated(
                accountId = model.accountId,
                api = model.api,
                vaultId = card.vaultId,
                spaceSummaryLang = spaceSummaryLang,
                vaultIdOfCard = { cid -> model.index.byId[cid]?.vaultId ?: model.index.lockedCards[cid] },
                isVaultAllowed = model::mayUseFeedAi,
                mayPersist = model::mayKeepFeedAi,
                privateSpaces = { model.unlockedPrivateFeeds },
            )
        }
    }

    // Batched implicit signals (`open` immediately + `dwell` after 6s visible foreground, flushed on exit/pause).
    val lifecycleOwner = LocalLifecycleOwner.current
    var isResumed by remember {
        mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
    }
    DisposableEffect(lifecycleOwner, card.id, model.accountId) {
        val accId = model.accountId
        val api = model.api
        val obs = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> isResumed = true
                Lifecycle.Event.ON_PAUSE, Lifecycle.Event.ON_STOP -> {
                    isResumed = false
                    model.scope.launch { FeedSignalCollector.flushNow(accId, api) }
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(obs)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(obs)
            model.scope.launch { FeedSignalCollector.flushNow(accId, api) }
        }
    }
    LaunchedEffect(card.id, model.accountId, canInteract) {
        if (canInteract) {
            FeedSignalCollector.track(
                accountId = model.accountId,
                card = card,
                vault = vault,
                viewOnly = model.viewOnly,
                signal = "open",
                api = model.api,
                scope = model.scope,
            )
        }
    }
    var dwellTracked by remember(card.id, model.accountId) { mutableStateOf(false) }
    var dwellAccumMs by remember(card.id, model.accountId) { mutableStateOf(0L) }
    LaunchedEffect(card.id, model.accountId, canInteract, isResumed, dwellTracked) {
        if (!canInteract || !isResumed || dwellTracked) return@LaunchedEffect
        val remaining = (FeedSignalCollector.DWELL_THRESHOLD_MS - dwellAccumMs).coerceAtLeast(0L)
        val started = System.currentTimeMillis()
        try {
            if (remaining > 0L) delay(remaining)
            dwellAccumMs = FeedSignalCollector.DWELL_THRESHOLD_MS
            dwellTracked = true
            FeedSignalCollector.track(
                accountId = model.accountId,
                card = card,
                vault = vault,
                viewOnly = model.viewOnly,
                signal = "dwell",
                api = model.api,
                scope = model.scope,
            )
        } catch (e: CancellationException) {
            dwellAccumMs = (dwellAccumMs + (System.currentTimeMillis() - started).coerceAtLeast(0L))
                .coerceAtMost(FeedSignalCollector.DWELL_THRESHOLD_MS)
            throw e
        }
    }

    var postSummaryHasSummary by remember(card.id) { mutableStateOf(false) }
    var postSummaryRunning by remember(card.id) { mutableStateOf(false) }
    var postSummaryTriggerSeq by remember(card.id) { mutableIntStateOf(0) }
    var refetching by remember(card.id) { mutableStateOf(false) }
    var pttCommentsRefreshSeq by remember(card.id) { mutableIntStateOf(0) }
    val refetchScope = rememberCoroutineScope()
    LaunchedEffect(feedPostAiAllowed) {
        if (!feedPostAiAllowed) {
            postSummaryHasSummary = false
            postSummaryRunning = false
            postSummaryTriggerSeq = 0
        }
    }
    val shortMediaGroup = remember(card.id) { ShortMediaGroupState() }

    val canManage = model.canManage(card) && !card.deleted
    val canPin = model.canPin(card)
    val canRefetchCard = feed != null &&
        !isDcard &&
        !model.viewOnly &&
        vault != null &&
        !vault.isEncrypted &&
        !vault.isWithheld &&
        vault.id !in model.lockedVaults &&
        !card.deleted &&
        !card.archived &&
        !card.template &&
        card.seq > 0L &&
        if (isPtt) vault.role != "viewer" else vault.isAdmin

    fun runRefetchCard() {
        if (!canRefetchCard || refetching) return
        val targetVaultId = card.vaultId
        val targetCardId = card.id
        val targetAccountId = model.accountId
        refetching = true
        refetchScope.launch {
            try {
                val res = model.api.refetchFeedCard(targetVaultId, targetCardId)
                if (model.accountId != targetAccountId) return@launch
                runCatching { model.sync?.sync() }
                if (isPtt) pttCommentsRefreshSeq++
                val toast = when {
                    isPtt && res.commentCount != null -> "Refetched post · ${res.commentCount} comments"
                    isPtt -> "Refetched latest PTT post"
                    else -> "Refetched latest post"
                }
                model.say(toast)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (model.accountId == targetAccountId) {
                    model.say(PttFeeds.friendlyError(e, "Could not refetch post."))
                }
            } finally {
                if (model.accountId == targetAccountId) refetching = false
            }
        }
    }

    fun applyQuickFilterAndReturn(qf: FeedQuickFilter) {
        model.feedQuickFilter = qf
        back()
    }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar(
            title = vault?.name?.ifBlank { null } ?: header?.sourceLabel ?: "Post",
            openDrawer = null,
            filters = false,
            eye = false,
            back = back,
        ) {
            if (feedPostAiAllowed && !postSummaryHasSummary) {
                IconButton(
                    onClick = { if (!postSummaryRunning) postSummaryTriggerSeq++ },
                    enabled = !postSummaryRunning,
                ) {
                    Icon(
                        Icons.Outlined.AutoAwesome,
                        contentDescription = if (postSummaryRunning) "Summarizing…" else "Summarize",
                        tint = if (postSummaryRunning) Theme.muted else Theme.accent,
                    )
                }
            }
            if (canRefetchCard) {
                IconButton(
                    onClick = { runRefetchCard() },
                    enabled = !refetching,
                ) {
                    Icon(
                        Icons.Outlined.Refresh,
                        contentDescription = if (refetching) "Refetching…" else "Refetch",
                        tint = if (refetching) Theme.muted else Theme.text,
                    )
                }
            }
            if (safeUrl != null) {
                IconButton(onClick = { runCatching { uriHandler.openUri(safeUrl) } }) {
                    Icon(Icons.AutoMirrored.Outlined.OpenInNew, "Open original", tint = Theme.text)
                }
            }
            Box {
                IconButton(onClick = { menuOpen = true }) {
                    Icon(Icons.Outlined.MoreHoriz, "More actions", tint = Theme.text)
                }
                DropdownMenu(
                    expanded = menuOpen,
                    onDismissRequest = { menuOpen = false },
                    containerColor = Theme.raised,
                ) {
                    var hasGroup1 = false
                    if (canSaveToSpace) {
                        hasGroup1 = true
                        DropdownMenuItem(
                            text = { Text("Save to Space…") },
                            leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Forward, null, Modifier.size(18.dp)) },
                            onClick = { menuOpen = false; showSaveToSpace = true },
                        )
                    }
                    if (isPtt) {
                        hasGroup1 = true
                        DropdownMenuItem(
                            text = { Text("Original line breaks") },
                            trailingIcon = {
                                if (preserveLineBreaks) Icon(Icons.Outlined.Check, null, Modifier.size(18.dp), tint = Theme.accent)
                            },
                            onClick = {
                                preserveLineBreaks = !preserveLineBreaks
                                menuOpen = false
                            },
                        )
                    }
                    if (canPin) {
                        hasGroup1 = true
                        DropdownMenuItem(
                            text = { Text(if (card.pinnedAt != null) "Unpin" else "Pin") },
                            leadingIcon = { Icon(Icons.Outlined.PushPin, null, Modifier.size(18.dp)) },
                            onClick = { menuOpen = false; model.togglePin(card, card.pinnedAt == null) },
                        )
                    }
                    if (!model.viewOnly && !card.archived && !card.deleted) {
                        hasGroup1 = true
                        DropdownMenuItem(
                            text = { Text("Remind…") },
                            leadingIcon = { Icon(Icons.Outlined.Notifications, null, Modifier.size(18.dp)) },
                            onClick = { menuOpen = false; model.panel = EntryPanel.Remind(card.id) },
                        )
                    }
                    if (canInteract) {
                        hasGroup1 = true
                        // Like is under the post.
                        val less = remember(FeedInteractionsStore.version, card.id) {
                            FeedInteractionsStore.voteOf(model.accountId, card.id) == -1
                        }
                        FeedVoteMenuItem("Less like this", on = less, Icons.Outlined.ThumbDown) {
                            menuOpen = false
                            voteOnFeedPost(model, card, vault, if (less) 0 else -1, sayTakenBack = true)
                        }
                    }
                    if (hasGroup1) HorizontalDivider(color = Theme.line)
                    DropdownMenuItem(
                        text = { Text("Copy") },
                        leadingIcon = { Icon(Icons.Outlined.ContentCopy, null, Modifier.size(18.dp)) },
                        onClick = {
                            menuOpen = false
                            val cm = context.getSystemService(ClipboardManager::class.java)
                            val plain = listOf(card.displayTitle, Doc.plainText(card.content)).filter { it.isNotBlank() }.joinToString("\n\n")
                            cm?.setPrimaryClip(ClipData.newPlainText("Post", plain))
                            model.say("Copied")
                        },
                    )
                    if (safeUrl != null) {
                        DropdownMenuItem(
                            text = { Text("Copy original link") },
                            leadingIcon = { Icon(Icons.Outlined.ContentCopy, null, Modifier.size(18.dp)) },
                            onClick = {
                                menuOpen = false
                                val cm = context.getSystemService(ClipboardManager::class.java)
                                cm?.setPrimaryClip(ClipData.newPlainText("Original link", safeUrl))
                                model.say("Link copied")
                            },
                        )
                    }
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
                        HorizontalDivider(color = Theme.line)
                        DropdownMenuItem(
                            text = { Text(if (card.archived) "Unarchive" else "Archive") },
                            leadingIcon = { Icon(Icons.Outlined.Archive, null, Modifier.size(18.dp)) },
                            onClick = { menuOpen = false; model.archive(listOf(card.id), !card.archived); back() },
                        )
                        DropdownMenuItem(
                            text = { Text("Move to Trash", color = Theme.alert) },
                            leadingIcon = { Icon(Icons.Outlined.Delete, null, Modifier.size(18.dp), tint = Theme.alert) },
                            onClick = { menuOpen = false; model.trash(listOf(card.id)); back() },
                        )
                    }
                }
            }
        }

        val scroll = rememberScrollState()
        var commentsTop by remember(card.id) { mutableIntStateOf(-1) }
        LaunchedEffect(card.id) {
            if (model.feedPostAtComments != card.id) return@LaunchedEffect
            model.feedPostAtComments = null
            scroll.scrollTo(snapshotFlow { commentsTop }.first { it >= 0 })
        }
        CompositionLocalProvider(LocalShortMediaGroup provides shortMediaGroup) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(scroll)
                    .navigationBarsPadding()
                    .imePadding()
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Author & breadcrumb header
                if (feed != null && header != null) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        FeedAvatar(
                            name = header.primary,
                            gender = feed.dcardAuthorGender,
                            avatarUrl = feed.dcardAuthorAvatar,
                            seed = feed.author ?: header.sourceLabel,
                            size = 40.dp,
                            allowProxy = allowAvatarProxy,
                            proxyOnError = allowAvatarProxy,
                        )
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                                itemVerticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(header.primary, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                                header.destination?.let { dest ->
                                    Text("›", fontSize = 13.sp, color = Theme.muted)
                                    Text(
                                        dest,
                                        fontSize = 13.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = Theme.accent,
                                        modifier = Modifier.clickable {
                                            applyQuickFilterAndReturn(
                                                FeedQuickFilter(
                                                    vaultId = card.vaultId,
                                                    kind = FeedQuickFilter.Kind.SOURCE,
                                                    value = header.sourceLabel,
                                                    label = dest,
                                                    sourceKey = dev.notesapp.core.FeedDigest.feedSourceKey(feed).takeIf { it.isNotEmpty() },
                                                ),
                                            )
                                        },
                                    )
                                }
                                header.category?.let { cat ->
                                    Text("›", fontSize = 13.sp, color = Theme.muted)
                                    Text(
                                        cat,
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = Theme.accent,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(6.dp))
                                            .background(Theme.accentSoft)
                                            .clickable {
                                                applyQuickFilterAndReturn(FeedQuickFilter(card.vaultId, FeedQuickFilter.Kind.CATEGORY, cat, cat))
                                            }
                                            .padding(horizontal = 6.dp, vertical = 1.dp),
                                    )
                                }
                            }
                            Text(
                                text = buildString {
                                    if (!header.primaryTitle.isNullOrBlank()) append("${header.primaryTitle} · ")
                                    append(relTime.full)
                                },
                                fontSize = 12.sp,
                                color = Theme.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                // Post title
                if (displayTitle.isNotBlank()) {
                    SelectionContainer {
                        Text(
                            text = displayTitle,
                            fontSize = 20.sp,
                            lineHeight = 27.sp,
                            fontWeight = FontWeight.Bold,
                            color = Theme.text,
                        )
                    }
                }

                // Stats strip + interactive Like/Save (Summarize/Refetch/Original live in the sticky top bar)
                FeedStatsStrip(card = card, commentCount = commentCount, vault = vault, interactive = true)

                // Dcard clickable #topic chips
                if (feed != null && feed.dcardTopics.isNotEmpty()) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        for (topic in feed.dcardTopics) {
                            Text(
                                text = "#$topic",
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.Medium,
                                color = Theme.accent,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(Theme.accentSoft)
                                    .clickable {
                                        applyQuickFilterAndReturn(FeedQuickFilter(card.vaultId, FeedQuickFilter.Kind.TOPIC, topic, "#$topic"))
                                    }
                                    .padding(horizontal = 9.dp, vertical = 4.dp),
                            )
                        }
                    }
                }

                // In-post AI summary card (unmounts cleanly when disallowed so toggling viewOnly re-hydrates cache fresh)
                if (feedPostAiAllowed) {
                    FeedPostAiSummary(
                        card = card,
                        cloudAiAllowed = feedPostAiAllowed,
                        spaceSummaryLang = spaceSummaryLang,
                        manualTriggerSeq = postSummaryTriggerSeq,
                        onStatusChange = { hasSummary, running ->
                            postSummaryHasSummary = hasSummary
                            postSummaryRunning = running
                        },
                    )
                }

                HorizontalDivider(color = Theme.line)

                // Rich Feed Reader Body (PTT ANSI + reflow + interleaved images / YouTube / quoted posts / short-media)
                FeedReaderBody(
                    card = card,
                    preserveLineBreaks = preserveLineBreaks,
                    allowShortMediaPreview = allowShortMediaPreview,
                    onOpenImage = { lightboxUrl = it },
                    onOpenQuotedCard = { quotedId -> model.page = Page.FeedPost(quotedId, card.vaultId) },
                )

                // PTT same-title series navigator
                if (isPtt) {
                    PttSeriesSection(card)
                }

                // Comments section
                if (isDcard || feed?.isPttArticle == true) Box(Modifier.onPlaced { commentsTop = it.positionInParent().y.roundToInt() }) {
                    if (isDcard) {
                        DcardCommentsSection(
                            card = card,
                            vault = vault,
                            allowShortMediaPreview = allowShortMediaPreview,
                            onOpenImage = { lightboxUrl = it },
                        )
                    } else {
                        PttCommentsSection(
                            card = card,
                            compact = false,
                            allowShortMediaPreview = allowShortMediaPreview,
                            refreshSeq = pttCommentsRefreshSeq,
                            onOpenImage = { lightboxUrl = it },
                        )
                    }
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

    lightboxUrl?.let { imgUrl ->
        Dialog(
            onDismissRequest = { lightboxUrl = null },
            properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
        ) {
            Box(
                Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.92f))
                    .clickable { lightboxUrl = null },
                contentAlignment = Alignment.Center,
            ) {
                FeedRemoteImage(
                    url = imgUrl,
                    contentDescription = "Full size image",
                    contentScale = ContentScale.Fit,
                    proxyOnError = true,
                    allowProxy = allowShortMediaPreview,
                    maxDim = 2048,
                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                )
                IconButton(
                    onClick = { lightboxUrl = null },
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(top = statusBarTop() + 8.dp, end = 12.dp)
                        .clip(CircleShape)
                        .background(Color.Black.copy(alpha = 0.55f)),
                ) {
                    Icon(Icons.Outlined.Close, "Close", tint = Color.White)
                }
            }
        }
    }
}

private sealed class ReaderSegment {
    data class StyledText(val annotated: AnnotatedString) : ReaderSegment()
    data class InlineImage(val url: String) : ReaderSegment()
    data class YouTube(val info: YouTubeEmbedInfo) : ReaderSegment()
    data class QuotedPost(val post: DcardQuotedPost) : ReaderSegment()
    data class ShortMedia(val match: ShortMediaMatch) : ReaderSegment()
    data class Link(val url: String) : ReaderSegment()
}

private sealed class ReaderBlockModel {
    data class Paragraph(val segments: List<ReaderSegment>) : ReaderBlockModel()
    data class Heading(val text: String) : ReaderBlockModel()
    data class Blockquote(val children: List<ReaderBlockModel>) : ReaderBlockModel()
    data class ListBlock(val ordered: Boolean, val start: Int, val items: List<List<ReaderBlockModel>>) : ReaderBlockModel()
    data class Code(val text: String) : ReaderBlockModel()
    data object Rule : ReaderBlockModel()
    data class StandaloneImage(val url: String) : ReaderBlockModel()
    data class StandaloneShortMedia(val match: ShortMediaMatch) : ReaderBlockModel()
}

private data class PreparedReaderDoc(
    val blocks: List<ReaderBlockModel>,
    val remainingQuoted: List<DcardQuotedPost>,
    val remainingImages: List<String>,
)

private val READER_URL_RE = Regex("https?://[^\\s<>\"'\\]）」。，、]+", RegexOption.IGNORE_CASE)

/**
 * Renders a feed entry's TipTap JSON body with:
 * - Pure `remember(...)` precomputation of blocks & media deduplication (no mutable state mutated during composition)
 * - PTT ANSI SGR styles (`pttStyle` mark & raw ANSI escapes) + 80-col reflow (toggleable via `preserveLineBreaks`)
 * - Interleaved inline images (`allowProxy` E2EE-guarded), YouTube cards (deduped), quoted Dcard posts, `lurl.cc`/`myppt.cc` short-media cards
 * - Bottom gallery for non-embedded feed images, remaining quoted posts, and Drive-archived `AttachedPhotos`
 */
@Composable
fun FeedReaderBody(
    card: Card,
    preserveLineBreaks: Boolean,
    allowShortMediaPreview: Boolean,
    onOpenImage: (String) -> Unit,
    onOpenQuotedCard: (String) -> Unit,
) {
    val feed = card.feed
    val uriHandler = LocalUriHandler.current
    val dark = Theme.dark
    val accent = Theme.accent
    val textColor = Theme.text
    val mutedColor = Theme.muted
    val sunkenColor = Theme.sunken
    val monoFont = Theme.mono

    val linkStyle = card.payload["preview"]["links"].str ?: Settings.linkStyle

    val prepared = remember(card.id, card.updatedAt, card.content, feed, preserveLineBreaks, linkStyle, dark, accent, textColor, mutedColor, sunkenColor) {
        val feedImageSet = feed?.images.orEmpty().mapTo(HashSet()) { PttFeeds.normalizeImageUrl(it) ?: it }
        val archivedKeys = feed?.archivedImages.orEmpty().mapNotNull(FeedDisplay::feedImageDedupeKey).toSet()
        val quotedByPostId = feed?.dcardQuotedPosts.orEmpty().associateBy { it.postId }
        val isPtt = feed?.platform.equals("ptt", ignoreCase = true)
        val effectiveDoc = if (isPtt && !preserveLineBreaks) {
            PttReflow.reflowDoc(card.content) { raw -> FeedDisplay.resolveInlineImageUrl(raw, feedImageSet) != null }
        } else {
            card.content
        }

        val seenImageKeys = HashSet<String>(archivedKeys)
        val seenVideoIds = HashSet<String>()
        val embeddedQuotedIds = HashSet<String>()
        val seenShortMediaUrls = HashSet<String>()
        // Links shown so far, as cards or in the text, and how many more may be cards.
        val seenLinkKeys = HashSet<String>()
        var linkCardsLeft = if (linkStyle == "off") 0 else FeedLinks.MAX_CARDS
        // The line before ends in a colon, naming what comes next.
        var afterColon = false

        /** Whether a link shows as a photo, a video, a quoted post or short media instead of its address. */
        fun showsInPlace(url: String) = FeedDisplay.resolveInlineImageUrl(url, feedImageSet) != null ||
            FeedDisplay.parseYouTubeEmbed(url) != null || ShortMediaLink.parse(url) != null ||
            DcardParser.parsePostUrl(url)?.postId in quotedByPostId

        fun linkCardKey(url: String) = if (showsInPlace(url)) null else FeedLinks.cardKey(url, feed?.url)

        fun pttSpanStyle(attrs: PttStyleAttrs): SpanStyle {
            val resolved = PttStyle.resolveColors(attrs, dark)
            val weight = when {
                resolved.fontWeight >= 700 -> FontWeight.Bold
                resolved.fontWeight >= 600 -> FontWeight.SemiBold
                resolved.fontWeight >= 500 -> FontWeight.Medium
                else -> FontWeight.Normal
            }
            if (resolved.isDimChip) return SpanStyle(color = mutedColor, background = sunkenColor)
            if (resolved.isBareHighlight) return SpanStyle(color = textColor, fontWeight = FontWeight.Bold)
            return SpanStyle(
                color = resolved.fgArgb?.let { Color(it) } ?: Color.Unspecified,
                background = resolved.bgArgb?.let { Color(it) } ?: Color.Unspecified,
                fontWeight = weight,
            )
        }

        fun appendStyledText(builder: AnnotatedString.Builder, rawText: String, nodeMarks: List<JsonElement>) {
            val pttAttrs = nodeMarks.firstNotNullOfOrNull { PttStyle.fromMark(it) }
            val bold = nodeMarks.any { it["type"].str == "bold" }
            val italic = nodeMarks.any { it["type"].str == "italic" }
            val strike = nodeMarks.any { it["type"].str == "strike" }
            val underline = nodeMarks.any { it["type"].str == "underline" }
            val code = nodeMarks.any { it["type"].str == "code" }
            val linkHref = nodeMarks.firstOrNull { it["type"].str == "link" }?.get("attrs")?.get("href").str?.let(PttFeeds::safeHttpUrl)

            val baseStyle = SpanStyle(
                fontWeight = if (bold) FontWeight.Bold else null,
                fontStyle = if (italic) FontStyle.Italic else null,
                textDecoration = when {
                    underline && strike -> TextDecoration.combine(listOf(TextDecoration.Underline, TextDecoration.LineThrough))
                    underline -> TextDecoration.Underline
                    strike -> TextDecoration.LineThrough
                    else -> null
                },
                fontFamily = if (code) monoFont else null,
                background = if (code) sunkenColor else Color.Unspecified,
            )

            fun emitPieces(text: String, extra: SpanStyle?) {
                if (text.contains('\u001b')) {
                    for (run in PttStyle.parseAnsiText(text)) {
                        val runStyle = run.style?.let(::pttSpanStyle)
                        builder.withStyle(baseStyle) {
                            if (extra != null) withStyle(extra) {
                                if (runStyle != null) withStyle(runStyle) { append(run.text) } else append(run.text)
                            } else if (runStyle != null) {
                                withStyle(runStyle) { append(run.text) }
                            } else {
                                append(run.text)
                            }
                        }
                    }
                } else {
                    builder.withStyle(baseStyle) {
                        if (extra != null) withStyle(extra) { append(text) } else append(text)
                    }
                }
            }

            val pttSpan = pttAttrs?.let(::pttSpanStyle)
            if (linkHref != null) {
                builder.withLink(
                    LinkAnnotation.Url(
                        url = linkHref,
                        styles = TextLinkStyles(SpanStyle(color = accent, textDecoration = TextDecoration.Underline)),
                        linkInteractionListener = { runCatching { uriHandler.openUri(linkHref) } },
                    ),
                ) { emitPieces(rawText, pttSpan) }
            } else {
                emitPieces(rawText, pttSpan)
            }
        }

        fun isRawLabel(label: String?, href: String, cleanHref: String, extra: String? = null): Boolean {
            val t = label?.trim().orEmpty()
            return t.isEmpty() || t == href || t == cleanHref || (extra != null && t == extra)
        }

        fun buildParagraphSegments(children: List<JsonElement>): List<ReaderSegment> {
            val segments = mutableListOf<ReaderSegment>()
            var current = AnnotatedString.Builder()

            fun flushText() {
                val built = current.toAnnotatedString()
                if (built.text.isNotBlank()) {
                    segments.add(ReaderSegment.StyledText(built.subSequence(0, built.text.trimEnd('\n').length)))
                }
                current = AnnotatedString.Builder()
            }

            fun handleUrl(href: String, label: String?, marks: List<JsonElement>) {
                val cleanHref = href.trim().trimEnd('.', ',', ';', ':', '!', '?', ')', '】', '」', '）', '。', '，', '、')
                // 1. Inline image
                val imgSrc = FeedDisplay.resolveInlineImageUrl(cleanHref, feedImageSet)
                if (imgSrc != null) {
                    val raw = isRawLabel(label, href, cleanHref, imgSrc) ||
                        FeedDisplay.resolveInlineImageUrl(label?.trim().orEmpty(), feedImageSet) == imgSrc
                    if (!raw && label != null) appendStyledText(current, label, marks)
                    val key = FeedDisplay.feedImageDedupeKey(imgSrc) ?: imgSrc
                    if (seenImageKeys.add(key)) {
                        flushText()
                        segments.add(ReaderSegment.InlineImage(imgSrc))
                    }
                    return
                }
                // 2. YouTube embed (deduped by videoId, preserving non-raw custom link label)
                val yt = FeedDisplay.parseYouTubeEmbed(cleanHref)
                if (yt != null) {
                    if (!isRawLabel(label, href, cleanHref, yt.watchUrl) && label != null) {
                        appendStyledText(current, label, marks)
                    }
                    seenImageKeys.add("ytimg:${yt.videoId}")
                    if (seenVideoIds.add(yt.videoId)) {
                        flushText()
                        segments.add(ReaderSegment.YouTube(yt))
                    }
                    return
                }
                // 3. Quoted Dcard post (preserving non-raw custom link label)
                val dcardPost = DcardParser.parsePostUrl(cleanHref)
                val quoted = dcardPost?.postId?.let { quotedByPostId[it] }
                if (quoted != null) {
                    if (!isRawLabel(label, href, cleanHref, quoted.url) && label != null) {
                        appendStyledText(current, label, marks)
                    }
                    if (embeddedQuotedIds.add(quoted.postId)) {
                        flushText()
                        segments.add(ReaderSegment.QuotedPost(quoted))
                    }
                    return
                }
                // 4. Short-media link (lurl.cc / myppt.cc, preserving non-raw custom link label)
                val shortMedia = ShortMediaLink.parse(cleanHref)
                if (shortMedia != null) {
                    if (!isRawLabel(label, href, cleanHref, shortMedia.canonicalUrl) && label != null) {
                        appendStyledText(current, label, marks)
                    }
                    if (seenShortMediaUrls.add(shortMedia.canonicalUrl)) {
                        flushText()
                        segments.add(ReaderSegment.ShortMedia(shortMedia))
                    }
                    return
                }
                // Regular clickable link
                val safe = PttFeeds.safeHttpUrl(cleanHref)
                if (safe != null) {
                    // Not one whose label shows nothing: written again, it's the first anyone sees.
                    if (label == null || label.any { !it.isWhitespace() && it.category != CharCategory.FORMAT }) linkCardKey(safe)?.let(seenLinkKeys::add)
                    val linkMark = dev.notesapp.core.jobj("type" to dev.notesapp.core.j("link"), "attrs" to dev.notesapp.core.jobj("href" to dev.notesapp.core.j(safe)))
                    val effectiveMarks = if (marks.any { it["type"].str == "link" }) marks else marks + linkMark
                    appendStyledText(current, label?.takeIf { it.isNotEmpty() } ?: cleanHref, effectiveMarks)
                } else {
                    appendStyledText(current, label ?: href, marks)
                }
            }

            val lines = FeedLinks.lines(children)
            lines.forEachIndexed { n, written ->
                val cards = mutableListOf<String>()
                val onThisLine = HashSet<String>()
                var lineEnd = true
                val line = FeedLinks.takeLineEnd(written) decide@{ url, withWords ->
                    val key = linkCardKey(url)
                        ?: return@decide if (showsInPlace(url)) FeedLinks.LineEnd.PASS else FeedLinks.LineEnd.LEAVE
                    if (isPtt && lineEnd && FeedLinks.isCutAtMargin(written, lines.getOrNull(n + 1))) return@decide FeedLinks.LineEnd.LEAVE
                    lineEnd = false
                    // Once each: one written again, or added at the end by its source, goes. Not from after words that name it.
                    if (key in seenLinkKeys) {
                        return@decide if ((withWords || afterColon) && key !in onThisLine) FeedLinks.LineEnd.LEAVE else FeedLinks.LineEnd.TAKE
                    }
                    if (linkCardsLeft == 0) return@decide FeedLinks.LineEnd.LEAVE
                    onThisLine.add(key)
                    seenLinkKeys.add(key)
                    linkCardsLeft--
                    cards.add(0, url)
                    FeedLinks.LineEnd.TAKE
                }
                // A line that was only a link leaves no blank one behind.
                if (current.length > 0 && (line.isNotEmpty() || written.isEmpty())) current.append("\n")
                for (child in line) {
                    when (Doc.type(child)) {
                        "image" -> {
                            val src = child["attrs"]["src"].str.orEmpty()
                            val shortM = ShortMediaLink.parse(src)
                            if (shortM != null) {
                                if (seenShortMediaUrls.add(shortM.canonicalUrl)) {
                                    flushText()
                                    segments.add(ReaderSegment.ShortMedia(shortM))
                                }
                            } else {
                                val imgSrc = FeedDisplay.resolveInlineImageUrl(src, feedImageSet)
                                val k = imgSrc?.let { FeedDisplay.feedImageDedupeKey(it) ?: it }
                                if (imgSrc != null && k != null && seenImageKeys.add(k)) {
                                    flushText()
                                    segments.add(ReaderSegment.InlineImage(imgSrc))
                                }
                            }
                        }
                        "cardLink" -> {
                            val lbl = child["attrs"]["label"].str.orEmpty()
                            if (lbl.isNotEmpty()) current.append(lbl)
                        }
                        "text" -> {
                            val txt = child["text"].str.orEmpty()
                            val marks = child["marks"].arr.orEmpty()
                            val linkHref = marks.firstOrNull { it["type"].str == "link" }?.get("attrs")?.get("href").str
                            if (linkHref != null) {
                                handleUrl(linkHref, txt, marks)
                            } else if (txt.contains("http://", ignoreCase = true) || txt.contains("https://", ignoreCase = true)) {
                                for ((part, href) in FeedLinks.split(txt)) {
                                    if (href != null) handleUrl(href, null, marks) else appendStyledText(current, part, marks)
                                }
                            } else {
                                appendStyledText(current, txt, marks)
                            }
                        }
                    }
                }
                val said = FeedLinks.textOf(line).trim()
                if (said.isNotEmpty() || cards.isNotEmpty()) afterColon = cards.isEmpty() && (said.endsWith(':') || said.endsWith('：'))
                if (cards.isNotEmpty()) {
                    flushText()
                    cards.mapTo(segments) { ReaderSegment.Link(it) }
                }
            }
            flushText()
            return segments
        }

        fun buildBlocks(node: JsonElement): List<ReaderBlockModel> = when (Doc.type(node)) {
            "doc" -> node["content"].arr.orEmpty().flatMap(::buildBlocks)
            "paragraph" -> {
                val segs = buildParagraphSegments(node["content"].arr.orEmpty())
                if (segs.isNotEmpty()) listOf(ReaderBlockModel.Paragraph(segs)) else emptyList()
            }
            "heading" -> {
                val txt = Doc.inlineText(node)
                if (txt.isNotBlank()) listOf(ReaderBlockModel.Heading(txt)) else emptyList()
            }
            "blockquote" -> {
                val inner = node["content"].arr.orEmpty().flatMap(::buildBlocks)
                if (inner.isNotEmpty()) listOf(ReaderBlockModel.Blockquote(inner)) else emptyList()
            }
            "bulletList", "orderedList" -> {
                val ordered = Doc.type(node) == "orderedList"
                val start = node["attrs"]["start"].str?.toIntOrNull() ?: 1
                val items = node["content"].arr.orEmpty().map { item -> item["content"].arr.orEmpty().flatMap(::buildBlocks) }
                if (items.any { it.isNotEmpty() }) listOf(ReaderBlockModel.ListBlock(ordered, start, items)) else emptyList()
            }
            "codeBlock" -> {
                val code = Doc.inlineText(node).trimEnd('\n')
                if (code.isNotBlank()) listOf(ReaderBlockModel.Code(code)) else emptyList()
            }
            "horizontalRule" -> listOf(ReaderBlockModel.Rule)
            "image" -> {
                val src = node["attrs"]["src"].str.orEmpty()
                val shortM = ShortMediaLink.parse(src)
                if (shortM != null && seenShortMediaUrls.add(shortM.canonicalUrl)) {
                    listOf(ReaderBlockModel.StandaloneShortMedia(shortM))
                } else {
                    val imgSrc = FeedDisplay.resolveInlineImageUrl(src, feedImageSet)
                    val k = imgSrc?.let { FeedDisplay.feedImageDedupeKey(it) ?: it }
                    if (imgSrc != null && k != null && seenImageKeys.add(k)) listOf(ReaderBlockModel.StandaloneImage(imgSrc))
                    else emptyList()
                }
            }
            else -> emptyList()
        }

        val blocks = buildBlocks(effectiveDoc)
        val remainingQuoted = feed?.dcardQuotedPosts.orEmpty().filter { it.postId !in embeddedQuotedIds }
        val remainingImages = feed?.images.orEmpty().mapNotNull { raw ->
            val resolved = FeedDisplay.resolveInlineImageUrl(raw, feedImageSet) ?: return@mapNotNull null
            val k = FeedDisplay.feedImageDedupeKey(resolved) ?: resolved
            if (seenImageKeys.add(k)) resolved else null
        }
        PreparedReaderDoc(blocks, remainingQuoted, remainingImages)
    }

    @Composable
    fun RenderSegments(segments: List<ReaderSegment>, inQuote: Boolean = false) {
        for (seg in segments) {
            when (seg) {
                is ReaderSegment.StyledText -> {
                    SelectionContainer {
                        Text(
                            text = seg.annotated,
                            fontSize = if (inQuote) 14.sp else 15.5.sp,
                            lineHeight = if (inQuote) 21.sp else 24.sp,
                            color = if (inQuote) Theme.muted else Theme.text,
                        )
                    }
                }
                is ReaderSegment.InlineImage -> {
                    FeedRemoteImage(
                        url = seg.url,
                        contentDescription = "Inline post image",
                        contentScale = ContentScale.FillWidth,
                        allowProxy = allowShortMediaPreview,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 80.dp, max = 460.dp),
                        onClick = { onOpenImage(seg.url) },
                    )
                }
                is ReaderSegment.YouTube -> FeedYouTubeCard(seg.info)
                is ReaderSegment.QuotedPost -> DcardQuotedPostCardView(seg.post, card.vaultId, onOpenQuotedCard)
                is ReaderSegment.ShortMedia -> ShortMediaLinkCard(seg.match, card.createdAt, allowShortMediaPreview, onOpenImage)
                is ReaderSegment.Link -> LinkCard(seg.url, compact = linkStyle == "compact", preview = allowShortMediaPreview, inPost = true)
            }
        }
    }

    @Composable
    fun RenderBlockModel(block: ReaderBlockModel, inQuote: Boolean = false) {
        when (block) {
            is ReaderBlockModel.Paragraph -> RenderSegments(block.segments, inQuote)
            is ReaderBlockModel.Heading -> SelectionContainer {
                Text(block.text, fontSize = 17.5.sp, fontWeight = FontWeight.Bold, color = Theme.text)
            }
            is ReaderBlockModel.Blockquote -> {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(IntrinsicSize.Min)
                        .clip(RoundedCornerShape(8.dp))
                        .background(Theme.sunken.copy(alpha = 0.6f))
                        .padding(vertical = 6.dp, horizontal = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(Modifier.width(3.dp).fillMaxHeight().clip(RoundedCornerShape(2.dp)).background(Theme.accent.copy(alpha = 0.6f)))
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (child in block.children) RenderBlockModel(child, inQuote = true)
                    }
                }
            }
            is ReaderBlockModel.ListBlock -> {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    block.items.forEachIndexed { idx, children ->
                        // One that was only a link shown before has nothing left, and the rest keep their numbers.
                        if (children.isEmpty()) return@forEachIndexed
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(if (block.ordered) "${block.start + idx}." else "•", fontSize = 15.sp, color = Theme.muted)
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                for (c in children) RenderBlockModel(c, inQuote)
                            }
                        }
                    }
                }
            }
            is ReaderBlockModel.Code -> SelectionContainer {
                Text(
                    text = block.text,
                    fontSize = 13.sp,
                    fontFamily = Theme.mono,
                    color = Theme.text,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .background(Theme.sunken)
                        .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                        .padding(10.dp),
                )
            }
            ReaderBlockModel.Rule -> HorizontalDivider(color = Theme.line)
            is ReaderBlockModel.StandaloneImage -> {
                val isSticker = FeedDisplay.isDcardStickerUrl(block.url)
                FeedRemoteImage(
                    url = block.url,
                    contentDescription = if (isSticker) "View sticker" else "Post image",
                    contentScale = if (isSticker) ContentScale.Fit else ContentScale.FillWidth,
                    allowProxy = allowShortMediaPreview,
                    isSticker = isSticker,
                    modifier = if (isSticker) {
                        Modifier.widthIn(max = 160.dp).heightIn(max = 160.dp)
                    } else {
                        Modifier.fillMaxWidth().heightIn(min = 80.dp, max = 460.dp)
                    },
                    onClick = { onOpenImage(block.url) },
                )
            }
            is ReaderBlockModel.StandaloneShortMedia -> ShortMediaLinkCard(block.match, card.createdAt, allowShortMediaPreview, onOpenImage)
        }
    }

    val hasAttachedPhotos = remember(card.content) { Doc.photoIds(card.content).isNotEmpty() }

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        for (block in prepared.blocks) RenderBlockModel(block)

        for (qp in prepared.remainingQuoted) {
            DcardQuotedPostCardView(qp, card.vaultId, onOpenQuotedCard)
        }

        if (prepared.remainingImages.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                for (imgUrl in prepared.remainingImages) {
                    val isSticker = FeedDisplay.isDcardStickerUrl(imgUrl)
                    FeedRemoteImage(
                        url = imgUrl,
                        contentDescription = if (isSticker) "View sticker" else "Feed attachment image",
                        contentScale = if (isSticker) ContentScale.Fit else ContentScale.FillWidth,
                        allowProxy = allowShortMediaPreview,
                        isSticker = isSticker,
                        modifier = if (isSticker) {
                            Modifier.widthIn(max = 160.dp).heightIn(max = 160.dp)
                        } else {
                            Modifier.fillMaxWidth().heightIn(min = 80.dp, max = 460.dp)
                        },
                        onClick = { onOpenImage(imgUrl) },
                    )
                }
            }
        }

        // Render Drive-archived photos (e.g. archivedImages replaced by Drive photo nodes in card.content).
        if (hasAttachedPhotos) {
            androidx.compose.foundation.layout.BoxWithConstraints(Modifier.fillMaxWidth()) {
                AttachedPhotos(card = card, maxWidth = maxWidth, edgeToEdge = false)
            }
        }
    }
}

/** Privacy-enhanced YouTube card showing `hqdefault.jpg` facade + play badge + start timestamp. */
@Composable
fun FeedYouTubeCard(info: YouTubeEmbedInfo) {
    val uriHandler = LocalUriHandler.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.surface)
            .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
            .clickable { runCatching { uriHandler.openUri(info.watchUrl) } },
    ) {
        Box(Modifier.fillMaxWidth().height(190.dp).background(Color.Black)) {
            FeedRemoteImage(
                url = info.thumbnailUrl,
                contentDescription = "YouTube video thumbnail",
                contentScale = ContentScale.Crop,
                showBrokenLink = false,
                modifier = Modifier.fillMaxSize(),
            )
            Box(
                Modifier
                    .align(Alignment.Center)
                    .size(52.dp)
                    .clip(CircleShape)
                    .background(Color(0xDDCC0000)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Outlined.PlayArrow, "Play on YouTube", Modifier.size(30.dp), tint = Color.White)
            }
            info.startSeconds?.let { sec ->
                Text(
                    text = Doc.clipLength(sec.toDouble()),
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(8.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(Color.Black.copy(alpha = 0.72f))
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                )
            }
        }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text("YouTube · ${info.videoId}", fontSize = 12.5.sp, fontWeight = FontWeight.Medium, color = Theme.text)
            Text("Watch on YouTube ↗", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.accent)
        }
    }
}

/** Quoted Dcard post card: opens in-app if synced in the same vault (`externalId == "dcard:<postId>"`), else opens Dcard web. */
@Composable
fun DcardQuotedPostCardView(
    post: DcardQuotedPost,
    vaultId: String,
    onOpenInApp: (String) -> Unit,
) {
    val model = LocalModel.current
    val uriHandler = LocalUriHandler.current
    val syncedCard = remember(post.postId, vaultId, model.cardsVersion) {
        val targetExt = "dcard:${post.postId}"
        model.index.live.firstOrNull {
            !it.deleted && it.vaultId == vaultId && it.feed?.externalId == targetExt
        }
    }
    val forumLabel = DcardParser.forumDisplayName(post.forum, post.forumName)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
            .clickable {
                if (syncedCard != null) onOpenInApp(syncedCard.id)
                else PttFeeds.safeHttpUrl(post.url)?.let { runCatching { uriHandler.openUri(it) } }
            }
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            FeedAvatar(
                name = post.author ?: forumLabel ?: "Dcard",
                gender = post.gender,
                avatarUrl = post.avatar,
                size = 22.dp,
            )
            Text(
                buildString {
                    append(post.author ?: "Dcard")
                    forumLabel?.let { append(" › $it") }
                },
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = Theme.muted,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                if (syncedCard != null) "Quoted post" else "Dcard ↗",
                fontSize = 11.sp,
                color = Theme.accent,
                fontWeight = FontWeight.Medium,
            )
        }
        Text(post.title, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
        post.excerpt?.takeIf { it.isNotBlank() }?.let {
            Text(it, fontSize = 12.5.sp, color = Theme.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if ((post.likeCount ?: 0) > 0 || (post.commentCount ?: 0) > 0) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                if ((post.likeCount ?: 0) > 0) {
                    Text("♥ ${DcardParser.formatCountLabel(post.likeCount)}", fontSize = 11.5.sp, color = Theme.muted)
                }
                if ((post.commentCount ?: 0) > 0) {
                    Text("💬 ${DcardParser.formatCountLabel(post.commentCount)}", fontSize = 11.5.sp, color = Theme.muted)
                }
            }
        }
    }
}

/**
 * `lurl.cc` / `myppt.cc` short-media link card calling `POST /api/feeds/resolve-short-media`:
 * - E2EE / view-only fail-closed: when `allowServerPreview` is false, renders ONLY a local external link.
 * - Auto-unlocks with Taipei UTC+8 date candidates (`MMDD`); falls back to manual password input + sibling broadcast.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ShortMediaLinkCard(
    match: ShortMediaMatch,
    postCreatedAt: Long?,
    allowServerPreview: Boolean,
    onOpenImage: (String) -> Unit,
) {
    val model = LocalModel.current
    val uriHandler = LocalUriHandler.current
    val scope = rememberCoroutineScope()
    val group = LocalShortMediaGroup.current

    // E2EE & destructive-URL fail-closed: never call server or read cross-space cache.
    if (!allowServerPreview || ShortMediaLink.isDestructiveUrl(match.canonicalUrl)) {
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(Theme.sunken)
                .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                .clickable { runCatching { uriHandler.openUri(match.canonicalUrl) } }
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(Icons.Outlined.Lock, null, Modifier.size(16.dp), tint = Theme.muted)
            Column(Modifier.weight(1f)) {
                Text(match.displayPath, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                Text("Preview disabled in encrypted or view-only mode · Open externally ↗", fontSize = 11.5.sp, color = Theme.muted)
            }
        }
        return
    }

    var state by remember(match.canonicalUrl) { mutableStateOf<ShortMediaResolveResponse?>(null) }
    var loading by remember(match.canonicalUrl) { mutableStateOf(true) }
    var error by remember(match.canonicalUrl) { mutableStateOf<String?>(null) }
    var passwordInput by remember(match.canonicalUrl) { mutableStateOf("") }
    var mediaHidden by remember(match.canonicalUrl) { mutableStateOf(false) }
    var reqSeq by remember(match.canonicalUrl) { mutableIntStateOf(0) }
    val triedPasswords = remember(match.canonicalUrl) { mutableSetOf<String>() }

    suspend fun resolve(explicitPassword: String? = null, includeDateCandidates: Boolean = false) {
        val seq = ++reqSeq
        if (explicitPassword != null) triedPasswords.add(explicitPassword)
        loading = true
        error = null
        try {
            val res = if (explicitPassword != null && !includeDateCandidates) {
                model.api.resolveShortMedia(match.canonicalUrl, password = explicitPassword)
            } else {
                val cands = buildList {
                    if (!explicitPassword.isNullOrBlank()) add(explicitPassword)
                    addAll(ShortMediaLink.buildDatePasswordCandidates(postCreatedAt))
                }.distinct()
                triedPasswords.addAll(cands)
                model.api.resolveShortMedia(match.canonicalUrl, candidatePasswords = cands)
            }
            if (seq != reqSeq) return
            triedPasswords.addAll(res.triedPasswords)
            state = res
            if (res.status == "ok") {
                val verifiedPwd = res.unlockedWith?.takeIf { it.isNotBlank() } ?: explicitPassword
                if (!verifiedPwd.isNullOrBlank()) {
                    triedPasswords.add(verifiedPwd)
                    group?.sharedPassword = verifiedPwd
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (seq == reqSeq) error = PttFeeds.friendlyError(e, "Could not load ${match.host} preview.")
        } finally {
            if (seq == reqSeq) loading = false
        }
    }

    LaunchedEffect(match.canonicalUrl) {
        val verified = group?.sharedPassword?.takeIf { it.isNotBlank() }
        resolve(explicitPassword = verified, includeDateCandidates = true)
    }

    // Sibling password broadcast: only retry when another card verified a password we haven't tried yet.
    val broadcastPwd = group?.sharedPassword
    LaunchedEffect(broadcastPwd, state?.status) {
        if (!broadcastPwd.isNullOrBlank() && broadcastPwd !in triedPasswords && state?.status == "password_required" && !loading) {
            resolve(explicitPassword = broadcastPwd)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = match.host,
                fontSize = 11.sp,
                fontWeight = FontWeight.Bold,
                color = Theme.accent,
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(Theme.accentSoft)
                    .padding(horizontal = 7.dp, vertical = 1.dp),
            )
            Text(
                text = state?.title?.takeIf { it.isNotBlank() } ?: match.displayPath,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                color = Theme.text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            val res = state
            if (res?.status == "ok" && !res.unlockedWith.isNullOrBlank()) {
                Text(
                    "Unlocked · ${res.unlockedWith}",
                    fontSize = 10.5.sp,
                    color = Theme.accent,
                    fontWeight = FontWeight.Medium,
                )
            } else if (res?.status == "external_only" && res.reason == "expired") {
                Text("Expired", fontSize = 11.sp, color = Theme.alert, fontWeight = FontWeight.SemiBold)
            }
            Text(
                "Open ↗",
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = Theme.accent,
                modifier = Modifier.clickable { runCatching { uriHandler.openUri(match.canonicalUrl) } },
            )
        }

        when {
            loading -> Text("Loading ${match.host} preview…", fontSize = 12.5.sp, color = Theme.muted)
            error != null -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(error!!, Modifier.weight(1f), fontSize = 12.5.sp, color = Theme.alert)
                TextButton(onClick = { scope.launch { resolve() } }) { Text("Retry") }
            }
            state?.status == "password_required" -> {
                val res = state!!
                Text(
                    if (res.wrongPassword) "Incorrect password. Try another password for ${match.displayPath}."
                    else "This ${match.host} link is password-protected.",
                    fontSize = 12.5.sp,
                    color = if (res.wrongPassword) Theme.alert else Theme.muted,
                )
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    BasicTextField(
                        value = passwordInput,
                        onValueChange = { passwordInput = it.take(32) },
                        singleLine = true,
                        textStyle = TextStyle(color = Theme.text, fontSize = 13.5.sp),
                        cursorBrush = SolidColor(Theme.accent),
                        modifier = Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(8.dp))
                            .background(Theme.surface)
                            .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        decorationBox = { inner ->
                            if (passwordInput.isEmpty()) Text("Enter password (e.g. 1221)", fontSize = 13.sp, color = Theme.muted)
                            inner()
                        },
                    )
                    Button(
                        enabled = passwordInput.isNotBlank() && !loading,
                        onClick = {
                            val pwd = passwordInput.trim()
                            if (pwd.isNotEmpty()) {
                                scope.launch { resolve(explicitPassword = pwd) }
                            }
                        },
                    ) { Text("Unlock") }
                }
            }
            state?.status == "external_only" -> {
                val res = state!!
                Text(
                    when (res.reason) {
                        "expired" -> "This ${match.host} link has expired or been removed."
                        else -> res.message?.takeIf { it.isNotBlank() } ?: "Open ${match.displayPath} in your browser to view."
                    },
                    fontSize = 12.5.sp,
                    color = Theme.muted,
                )
                if (res.reason != "expired") {
                    TextButton(onClick = { scope.launch { resolve() } }) { Text("Retry") }
                }
            }
            state?.status == "ok" -> {
                val res = state!!
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    val meta = listOfNotNull(res.uploadDate, res.fileSize, res.expiresText).joinToString(" · ")
                    if (meta.isNotBlank()) Text(meta, fontSize = 11.5.sp, color = Theme.muted) else Spacer(Modifier.width(1.dp))
                    Text(
                        if (mediaHidden) "Show media" else "Hide",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = Theme.accent,
                        modifier = Modifier.clickable { mediaHidden = !mediaHidden },
                    )
                }
                if (!mediaHidden) {
                    for (vid in res.videos) {
                        if (ShortMediaLink.isDestructiveUrl(vid)) continue
                        val safeVid = PttFeeds.safeHttpUrl(vid)?.takeIf { u ->
                            val uri = runCatching { java.net.URI(u) }.getOrNull()
                            uri != null &&
                                uri.scheme.equals("https", ignoreCase = true) &&
                                (uri.port == -1 || uri.port == 443) &&
                                uri.host?.let(DcardParser::isPublicHostname) == true
                        }
                        if (safeVid != null) {
                            OutlinedButton(onClick = { runCatching { uriHandler.openUri(safeVid) } }) {
                                Icon(Icons.Outlined.PlayArrow, null, Modifier.size(16.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("Play video ↗")
                            }
                        }
                    }
                    for (img in res.images) {
                        FeedRemoteImage(
                            url = img,
                            contentDescription = "${match.host} image",
                            contentScale = ContentScale.FillWidth,
                            proxyOnError = true,
                            allowProxy = allowServerPreview,
                            modifier = Modifier.fillMaxWidth().heightIn(min = 80.dp, max = 420.dp),
                            onClick = { onOpenImage(img) },
                        )
                    }
                }
            }
        }
    }
}

// --- Full Dcard Comments Section ---

private enum class DcardCommentFilter { ALL, POPULAR, HOST }

private const val INITIAL_VISIBLE_DCARD_COMMENTS = 40
private const val INITIAL_VISIBLE_DCARD_REPLIES = 2
private val DCARD_EXPLICIT_FLOOR_RE = Regex("^(?:#|b)(\\d+)(?:-(\\d+))?$", RegexOption.IGNORE_CASE)
private val DCARD_BARE_DIGITS_RE = Regex("^(\\d+)$")

/**
 * Full Dcard comments section matching Web's `DcardComments.tsx`:
 * - OP-pinned -> Popular -> All B1..BN ordering + sort switcher (`Default`, `Oldest`, `Newest`, `Most liked`)
 * - Nested subcomments (`B1-1`) with vertical thread line and expand/collapse
 * - Author highlight & block/unblock (for uniquely identifiable OP / `@persona` authors) + blocked tombstones
 * - Dcard AI comment summary (`POST /api/feeds/dcard/comments/summarize`)
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DcardCommentsSection(
    card: Card,
    vault: Vault?,
    allowShortMediaPreview: Boolean,
    onOpenImage: (String) -> Unit,
) {
    val feed = card.feed ?: return
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    val allComments = feed.dcardComments
    val totalCount = maxOf(feed.dcardCommentCount ?: 0, allComments.size)
    val cloudAiAllowed = !model.viewOnly &&
        vault != null &&
        model.mayUseFeedAi(vault.id) &&
        !card.deleted &&
        !card.archived &&
        !card.template &&
        card.seq > 0L
    val canBlockAuthors = !model.viewOnly && vault != null && vault.isAdmin && vault.isFeedSpace && !vault.isEncrypted
    val autoSummarizePrefs = rememberFeedAutoSummarizePrefs(cloudAiAllowed)
    val spaceSummaryLang = vault?.chat?.feed?.summaryLang.orEmpty()

    var sortMode by remember(card.id) { mutableStateOf("dcard") }
    var filterMode by remember(card.id) { mutableStateOf(DcardCommentFilter.ALL) }
    var query by remember(card.id) { mutableStateOf("") }
    var highlightedKey by remember(card.id) { mutableStateOf<String?>(null) }
    var focusIdentity by remember(card.id) { mutableStateOf<Pair<String, String>?>(null) } // key to display label
    var showAll by remember(card.id) { mutableStateOf(false) }
    var expandedReplies by remember(card.id) { mutableStateOf<Set<Int>>(emptySet()) }
    var peekedBlocked by remember(card.id) { mutableStateOf<Set<String>>(emptySet()) }

    val summaryLangKey = FeedCommentSummaries.langKey(spaceSummaryLang, autoSummarizePrefs?.lang)
    val summary = model.commentSummaries.of(card.id, summaryLangKey)
    var summarizing by remember(card.id) { mutableStateOf(false) }
    var summaryError by remember(card.id) { mutableStateOf<String?>(null) }
    var summarySeq by remember(card.id) { mutableIntStateOf(0) }
    var autoSummarizedFor by remember(card.id) { mutableStateOf<String?>(null) }

    val mutedAuthors = remember(vault?.chat?.feed?.mutedAuthors) {
        vault?.chat?.feed?.mutedAuthors.orEmpty().map { it.trim().trimStart('@').lowercase() }.toSet()
    }

    fun authorMuteToken(author: String, authorKey: String?): String? {
        if (authorKey != null && authorKey.startsWith("persona:", ignoreCase = true)) {
            return authorKey.substringAfter(':').trim().trimStart('@').takeIf { it.isNotEmpty() }
        }
        val m = Regex("@([A-Za-z0-9._-]{2,60})").find(author)
        return m?.groupValues?.getOrNull(1)
    }

    fun isAuthorBlocked(author: String, isHost: Boolean, authorKey: String?): Boolean {
        if (isHost) return false
        val tok = authorMuteToken(author, authorKey)?.lowercase() ?: return false
        return tok in mutedAuthors
    }

    fun toggleBlockAuthor(author: String, authorKey: String?, block: Boolean) {
        val targetVaultId = vault?.id ?: return
        val tok = authorMuteToken(author, authorKey) ?: return
        scope.launch {
            val fresh = model.vault(targetVaultId) ?: return@launch
            val curChat = fresh.chat ?: VaultChatSettings()
            val curFeed = curChat.feed ?: SpaceFeedSettings(enabled = true)
            val curList = curFeed.mutedAuthors.orEmpty()
            val nextList = if (block) {
                SpaceFeedSettings.normalizeMuteList(curList + tok, stripLeadingAt = true)
            } else {
                curList.filterNot { it.trim().trimStart('@').equals(tok, ignoreCase = true) }.ifEmpty { null }
            }
            val nextChat = curChat.copy(feed = curFeed.copy(enabled = true, mutedAuthors = nextList)).normalized()
            try {
                VaultEncryption(model).save(fresh, VaultChanges(chat = nextChat))
                model.say(if (block) "Blocked @$tok" else "Unblocked @$tok")
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                model.say("Couldn't update blocked authors.")
            }
        }
    }

    fun runSummary(force: Boolean) {
        if (!cloudAiAllowed || summarizing) return
        val seq = ++summarySeq
        val langKey = summaryLangKey
        val targetId = card.id
        val targetAccountId = model.accountId
        autoSummarizedFor = targetId
        summarizing = true
        summaryError = null
        scope.launch {
            try {
                // Omit `lang` so server resolves `vault.chat.feed.summaryLang` -> `profile.lang` -> `zh-Hant` (PR #136).
                val res = model.api.summarizeDcardComments(targetId, lang = null, force = force)
                if (seq == summarySeq && model.accountId == targetAccountId) model.commentSummaries.put(card, langKey, res)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (seq == summarySeq && model.accountId == targetAccountId) {
                    summaryError = PttFeeds.friendlyError(e, "Could not summarize comments.")
                }
            } finally {
                if (seq == summarySeq && model.accountId == targetAccountId) summarizing = false
            }
        }
    }

    val normSpaceLang = SpaceFeedSettings.canonicalFeedLang(spaceSummaryLang)
    val normProfileLang = SpaceFeedSettings.canonicalFeedLang(autoSummarizePrefs?.lang)
    LaunchedEffect(normSpaceLang, normProfileLang) {
        summarySeq++
        summarizing = false
        summaryError = null
        autoSummarizedFor = null
    }

    LaunchedEffect(cloudAiAllowed) {
        if (!cloudAiAllowed) {
            summarySeq++
            model.commentSummaries.drop(card.id)
            summarizing = false
            summaryError = null
        }
    }

    LaunchedEffect(cloudAiAllowed, autoSummarizePrefs, card.id, allComments.size) {
        if (!cloudAiAllowed || summary != null || summarizing || autoSummarizedFor == card.id) return@LaunchedEffect
        if (dev.notesapp.core.FeedDigest.shouldAutoSummarizeComments(
                autoSummarizePrefs?.autoSummarizeComments == true,
                autoSummarizePrefs?.autoSummarizeSources,
                feed,
                allComments.size,
            )
        ) {
            runSummary(force = false)
        }
    }

    val filtered = remember(allComments, filterMode, query, focusIdentity, mutedAuthors) {
        val q = query.trim()
        val explicitFloorMatch = if (q.isNotEmpty()) DCARD_EXPLICIT_FLOOR_RE.matchEntire(q) else null
        val explicitFloor = explicitFloorMatch?.groupValues?.getOrNull(1)?.toIntOrNull()
        val explicitSubFloor = explicitFloorMatch?.groupValues?.getOrNull(2)?.toIntOrNull()
        val bareDigitsFloor = if (explicitFloor == null && q.isNotEmpty()) DCARD_BARE_DIGITS_RE.matchEntire(q)?.groupValues?.getOrNull(1)?.toIntOrNull() else null
        val qLower = q.lowercase()
        val focusKey = focusIdentity?.first

        allComments.filter { c ->
            val key = DcardParser.uniqueCommentAuthorKey(c.author, c.isHost, c.authorKey)
            val blocked = isAuthorBlocked(c.author, c.isHost, c.authorKey)
            val passFilter = when (filterMode) {
                DcardCommentFilter.ALL -> true
                DcardCommentFilter.POPULAR -> c.isPopular || (c.likeCount ?: 0) >= 5
                DcardCommentFilter.HOST -> c.isHost || c.subComments.any { it.isHost }
            }
            if (!passFilter) return@filter false
            if (focusKey != null) {
                val matchMain = key == focusKey
                val matchSub = c.subComments.any { DcardParser.uniqueCommentAuthorKey(it.author, it.isHost, it.authorKey) == focusKey }
                if (!matchMain && !matchSub) return@filter false
            }
            if (q.isNotEmpty()) {
                if (explicitFloor != null) {
                    if (c.floor != explicitFloor) return@filter false
                    if (explicitSubFloor != null && c.subComments.none { it.subFloor == explicitSubFloor }) return@filter false
                } else {
                    val floorHit = bareDigitsFloor != null && c.floor == bareDigitsFloor
                    val mainHit = !blocked && (c.content.lowercase().contains(qLower) || c.author.lowercase().contains(qLower))
                    val subHit = c.subComments.any { sub ->
                        !isAuthorBlocked(sub.author, sub.isHost, sub.authorKey) &&
                            (sub.content.lowercase().contains(qLower) || sub.author.lowercase().contains(qLower))
                    }
                    if (!floorHit && !mainHit && !subHit) return@filter false
                }
            }
            true
        }
    }

    val sections = remember(filtered, sortMode) { DcardParser.orderComments(filtered, sortMode) }
    val showSectionHeaders = sections.size > 1
    val totalFiltered = sections.sumOf { it.comments.size }
    val autoExpandReplies = focusIdentity != null || query.isNotBlank() || filterMode == DcardCommentFilter.HOST

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.line, RoundedCornerShape(12.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Header row
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "Comments${if (totalCount > 0) " ($totalCount)" else ""}",
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                color = Theme.text,
            )
            // Sort picker
            var sortMenuOpen by remember { mutableStateOf(false) }
            val sortLabel = when (sortMode) {
                "oldest" -> "Oldest"
                "newest" -> "Newest"
                "likes" -> "Most liked"
                else -> "Dcard order"
            }
            Box {
                FeedSmallChip("Sort: $sortLabel ▾", false) { sortMenuOpen = true }
                DropdownMenu(expanded = sortMenuOpen, onDismissRequest = { sortMenuOpen = false }, containerColor = Theme.raised) {
                    MenuCheck("Dcard order (Pinned → Popular → All)", sortMode == "dcard") { sortMode = "dcard"; sortMenuOpen = false }
                    MenuCheck("Oldest first", sortMode == "oldest") { sortMode = "oldest"; sortMenuOpen = false }
                    MenuCheck("Newest first", sortMode == "newest") { sortMode = "newest"; sortMenuOpen = false }
                    MenuCheck("Most liked", sortMode == "likes") { sortMode = "likes"; sortMenuOpen = false }
                }
            }
            if (cloudAiAllowed && allComments.isNotEmpty()) {
                FeedSmallChip(if (summarizing) "Summarizing…" else "AI summary", summary != null) {
                    if (!summarizing) runSummary(force = false)
                }
            }
        }

        if (cloudAiAllowed) {
            summaryError?.let { Text(it, fontSize = 12.sp, color = Theme.alert) }
            summary?.let { s ->
                FeedCommentSummaryBox(
                    summary = s,
                    summarizing = summarizing,
                    onRefresh = { runSummary(force = true) },
                )
            }
        }

        if (allComments.isEmpty()) {
            Text("No comments synced for this post yet.", fontSize = 13.sp, color = Theme.muted)
            PttFeeds.safeHttpUrl(feed.url)?.let { safe ->
                Text(
                    "View comments on Dcard ↗",
                    fontSize = 12.5.sp,
                    color = Theme.accent,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.clickable { runCatching { uriHandler.openUri(safe) } },
                )
            }
        } else {
            // Filter chips (shown when >= 6 comments or focus active)
            if (allComments.size >= 6 || focusIdentity != null) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    if (allComments.size >= 6) {
                        FeedSmallChip("All (${allComments.size})", filterMode == DcardCommentFilter.ALL) { filterMode = DcardCommentFilter.ALL }
                        FeedSmallChip("Popular", filterMode == DcardCommentFilter.POPULAR) { filterMode = DcardCommentFilter.POPULAR }
                        FeedSmallChip("OP", filterMode == DcardCommentFilter.HOST) { filterMode = DcardCommentFilter.HOST }
                    }
                    focusIdentity?.let { (_, lbl) ->
                        FeedSmallChip("Only $lbl ×", true) { focusIdentity = null }
                    }
                }
            }

            // Search input
            BasicTextField(
                value = query,
                onValueChange = { query = it.take(64) },
                singleLine = true,
                textStyle = TextStyle(color = Theme.text, fontSize = 12.5.sp),
                cursorBrush = SolidColor(Theme.accent),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(Theme.surface)
                    .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                decorationBox = { inner ->
                    if (query.isEmpty()) Text("Search comments or jump to B5…", fontSize = 12.sp, color = Theme.muted)
                    inner()
                },
            )

            if (totalFiltered == 0) {
                Text("No comments match this filter.", fontSize = 12.5.sp, color = Theme.muted)
            } else {
                var remaining = if (showAll) Int.MAX_VALUE else INITIAL_VISIBLE_DCARD_COMMENTS
                for (sec in sections) {
                    if (remaining <= 0) break
                    val shownInSection = sec.comments.take(remaining)
                    remaining -= shownInSection.size
                    if (showSectionHeaders) {
                        Text(
                            sec.title,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.muted,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (comment in shownInSection) {
                            key("${sec.kind}-${comment.floor}") {
                                DcardCommentItemView(
                                    card = card,
                                    comment = comment,
                                    highlightedKey = highlightedKey,
                                    isBlocked = isAuthorBlocked(comment.author, comment.isHost, comment.authorKey),
                                    isPeeked = "c:${comment.floor}" in peekedBlocked,
                                    canBlock = canBlockAuthors,
                                    repliesExpanded = autoExpandReplies || comment.floor in expandedReplies,
                                    isSubBlocked = { sub -> isAuthorBlocked(sub.author, sub.isHost, sub.authorKey) },
                                    isSubPeeked = { sub -> "s:${comment.floor}-${sub.subFloor}" in peekedBlocked },
                                    allowShortMediaPreview = allowShortMediaPreview,
                                    onToggleHighlight = { k -> highlightedKey = if (highlightedKey == k) null else k },
                                    onFocusAuthor = { k, lbl -> focusIdentity = k to lbl },
                                    onToggleBlock = { author, key, blk -> toggleBlockAuthor(author, key, blk) },
                                    onTogglePeek = { itemKey ->
                                        peekedBlocked = if (itemKey in peekedBlocked) peekedBlocked - itemKey else peekedBlocked + itemKey
                                    },
                                    onToggleReplies = {
                                        expandedReplies = if (comment.floor in expandedReplies) expandedReplies - comment.floor else expandedReplies + comment.floor
                                    },
                                    onOpenImage = onOpenImage,
                                )
                            }
                        }
                    }
                }

                val hiddenCount = (totalFiltered - INITIAL_VISIBLE_DCARD_COMMENTS).coerceAtLeast(0)
                if (!showAll && hiddenCount > 0) {
                    Text(
                        "Show all $totalFiltered comments ($hiddenCount more)",
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                        color = Theme.accent,
                        modifier = Modifier.clickable { showAll = true }.padding(top = 4.dp),
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DcardCommentItemView(
    card: Card,
    comment: DcardComment,
    highlightedKey: String?,
    isBlocked: Boolean,
    isPeeked: Boolean,
    canBlock: Boolean,
    repliesExpanded: Boolean,
    isSubBlocked: (DcardSubComment) -> Boolean,
    isSubPeeked: (DcardSubComment) -> Boolean,
    allowShortMediaPreview: Boolean,
    onToggleHighlight: (String) -> Unit,
    onFocusAuthor: (String, String) -> Unit,
    onToggleBlock: (String, String?, Boolean) -> Unit,
    onTogglePeek: (String) -> Unit,
    onToggleReplies: () -> Unit,
    onOpenImage: (String) -> Unit,
) {
    val uriHandler = LocalUriHandler.current
    val authorKey = remember(comment.author, comment.isHost, comment.authorKey) {
        DcardParser.uniqueCommentAuthorKey(comment.author, comment.isHost, comment.authorKey)
    }
    val isHighlighted = authorKey != null && authorKey == highlightedKey
    val peekKey = "c:${comment.floor}"
    var menuOpen by remember(comment.floor) { mutableStateOf(false) }

    if (isBlocked && !isPeeked) {
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(Theme.surface.copy(alpha = 0.7f))
                .padding(horizontal = 10.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("B${comment.floor}", fontSize = 11.sp, color = Theme.muted)
            Text("This comment is blocked", Modifier.weight(1f), fontSize = 12.5.sp, color = Theme.muted)
            Text("Show", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.accent, modifier = Modifier.clickable { onTogglePeek(peekKey) })
            if (canBlock) {
                Text("Unblock", fontSize = 12.sp, color = Theme.muted, modifier = Modifier.clickable { onToggleBlock(comment.author, comment.authorKey, false) })
            }
        }
        return
    }

    val subs = comment.subComments
    val hasSubs = subs.isNotEmpty() || (comment.subCommentCount ?: 0) > 0
    val visibleSubs = if (repliesExpanded) subs else subs.take(INITIAL_VISIBLE_DCARD_REPLIES)
    val relTime = remember(comment.createdAt) { comment.createdAt?.let { FeedDisplay.formatRelativeFeedTime(it) } }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(if (isHighlighted) Theme.accentSoft else Theme.surface)
            .border(1.dp, if (isHighlighted) Theme.accent else Theme.line.copy(alpha = 0.6f), RoundedCornerShape(10.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().height(IntrinsicSize.Min),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // Left avatar + vertical thread line when replies exist
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                FeedAvatar(
                    name = comment.author,
                    gender = comment.gender,
                    avatarUrl = comment.avatar,
                    seed = authorKey ?: comment.author,
                    size = 28.dp,
                )
                if (hasSubs && visibleSubs.isNotEmpty()) {
                    Box(
                        Modifier
                            .padding(top = 4.dp)
                            .width(2.dp)
                            .weight(1f)
                            .background(Theme.line),
                    )
                }
            }

            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Text("B${comment.floor}", fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    Text(
                        text = comment.author,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = if (authorKey != null) Theme.accent else Theme.text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .then(if (authorKey != null) Modifier.clickable { onToggleHighlight(authorKey) } else Modifier),
                    )
                    if (comment.isHost) {
                        Text(
                            "OP",
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold,
                            color = Theme.accent,
                            modifier = Modifier.clip(RoundedCornerShape(4.dp)).background(Theme.accentSoft).padding(horizontal = 4.dp, vertical = 1.dp),
                        )
                    }
                    if (comment.isPinned) {
                        Text("Pinned", fontSize = 10.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent)
                    }
                    Spacer(Modifier.weight(1f))
                    if (relTime != null && relTime.label.isNotEmpty()) {
                        Text(relTime.label, fontSize = 11.sp, color = Theme.muted)
                    }
                    if ((comment.likeCount ?: 0) > 0) {
                        Text("♥ ${DcardParser.formatCountLabel(comment.likeCount)}", fontSize = 11.5.sp, color = Theme.muted)
                    }
                    if (isBlocked) {
                        Text("Hide", fontSize = 11.5.sp, color = Theme.accent, modifier = Modifier.clickable { onTogglePeek(peekKey) })
                    }
                    if (authorKey != null) {
                        Box {
                            Icon(
                                Icons.Outlined.MoreHoriz,
                                "Comment actions",
                                Modifier.size(18.dp).clickable { menuOpen = true },
                                tint = Theme.muted,
                            )
                            DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }, containerColor = Theme.raised) {
                                DropdownMenuItem(
                                    text = { Text(if (isHighlighted) "Remove highlight" else "Highlight comments by ${comment.author}") },
                                    onClick = { menuOpen = false; onToggleHighlight(authorKey) },
                                )
                                DropdownMenuItem(
                                    text = { Text("Only comments by ${comment.author}") },
                                    onClick = { menuOpen = false; onFocusAuthor(authorKey, comment.author) },
                                )
                                if (canBlock && !comment.isHost && authorKey.startsWith("persona:")) {
                                    DropdownMenuItem(
                                        text = { Text(if (isBlocked) "Unblock ${comment.author}" else "Block ${comment.author}", color = if (isBlocked) Theme.text else Theme.alert) },
                                        onClick = { menuOpen = false; onToggleBlock(comment.author, comment.authorKey, !isBlocked) },
                                    )
                                }
                            }
                        }
                    }
                }

                CommentBodyWithMedia(
                    content = comment.content,
                    postCreatedAt = card.createdAt,
                    allowShortMediaPreview = allowShortMediaPreview,
                    onOpenImage = onOpenImage,
                )
            }
        }

        // Nested subcomments (`B{floor}-{subFloor}`)
        if (visibleSubs.isNotEmpty()) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(start = 26.dp, top = 2.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (sub in visibleSubs) {
                    val subBlocked = isSubBlocked(sub)
                    val subPeekKey = "s:${comment.floor}-${sub.subFloor}"
                    val subPeeked = isSubPeeked(sub)
                    if (subBlocked && !subPeeked) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(6.dp))
                                .background(Theme.sunken)
                                .padding(horizontal = 8.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text("B${comment.floor}-${sub.subFloor}", fontSize = 10.5.sp, color = Theme.muted)
                            Text("This reply is blocked", Modifier.weight(1f), fontSize = 12.sp, color = Theme.muted)
                            Text("Show", fontSize = 11.5.sp, color = Theme.accent, modifier = Modifier.clickable { onTogglePeek(subPeekKey) })
                        }
                    } else {
                        val subKey = DcardParser.uniqueCommentAuthorKey(sub.author, sub.isHost, sub.authorKey)
                        val subHi = subKey != null && subKey == highlightedKey
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (subHi) Theme.accentSoft else Theme.sunken.copy(alpha = 0.7f))
                                .padding(8.dp),
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                        ) {
                            FeedAvatar(
                                name = sub.author,
                                gender = sub.gender,
                                avatarUrl = sub.avatar,
                                seed = subKey ?: sub.author,
                                size = 22.dp,
                            )
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                                    Text("B${comment.floor}-${sub.subFloor}", fontSize = 11.sp, color = Theme.muted)
                                    Text(
                                        sub.author,
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = if (subKey != null) Theme.accent else Theme.text,
                                        modifier = if (subKey != null) Modifier.clickable { onToggleHighlight(subKey) } else Modifier,
                                    )
                                    if (sub.isHost) {
                                        Text("OP", fontSize = 9.5.sp, fontWeight = FontWeight.Bold, color = Theme.accent)
                                    }
                                    Spacer(Modifier.weight(1f))
                                    if ((sub.likeCount ?: 0) > 0) {
                                        Text("♥ ${DcardParser.formatCountLabel(sub.likeCount)}", fontSize = 11.sp, color = Theme.muted)
                                    }
                                    if (subBlocked) {
                                        Text("Hide", fontSize = 11.sp, color = Theme.accent, modifier = Modifier.clickable { onTogglePeek(subPeekKey) })
                                    }
                                }
                                CommentBodyWithMedia(
                                    content = sub.content,
                                    postCreatedAt = card.createdAt,
                                    allowShortMediaPreview = allowShortMediaPreview,
                                    onOpenImage = onOpenImage,
                                )
                            }
                        }
                    }
                }
            }
        }

        val totalSubs = maxOf(comment.subCommentCount ?: 0, subs.size)
        val hiddenLoaded = (subs.size - visibleSubs.size).coerceAtLeast(0)
        if (hiddenLoaded > 0 || (repliesExpanded && subs.size > INITIAL_VISIBLE_DCARD_REPLIES)) {
            Text(
                text = if (repliesExpanded) "Hide replies" else "View $hiddenLoaded more ${if (hiddenLoaded == 1) "reply" else "replies"}",
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = Theme.accent,
                modifier = Modifier.padding(start = 34.dp).clickable(onClick = onToggleReplies),
            )
        } else if (totalSubs > subs.size) {
            PttFeeds.safeHttpUrl(card.feed?.url)?.let { safe ->
                Text(
                    text = "View all $totalSubs replies on Dcard ↗",
                    fontSize = 12.sp,
                    color = Theme.accent,
                    modifier = Modifier.padding(start = 34.dp).clickable { runCatching { uriHandler.openUri(safe) } },
                )
            }
        }
    }
}

/** Shared comment body renderer supporting clickable links + inline images (max 3), YouTube (max 2), and short-media cards (max 2). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun CommentBodyWithMedia(
    content: String,
    postCreatedAt: Long?,
    allowShortMediaPreview: Boolean,
    allowImageProxy: Boolean = allowShortMediaPreview,
    showImages: Boolean = true,
    onOpenImage: (String) -> Unit,
) {
    val uriHandler = LocalUriHandler.current
    val accent = Theme.accent
    val linked = remember(content, accent) {
        buildAnnotatedString {
            for ((piece, href) in Doc.splitLinks(content)) {
                val safeHref = PttFeeds.safeHttpUrl(href)
                if (safeHref != null) {
                    withLink(
                        LinkAnnotation.Url(
                            url = safeHref,
                            styles = TextLinkStyles(SpanStyle(color = accent, textDecoration = TextDecoration.Underline)),
                            linkInteractionListener = { runCatching { uriHandler.openUri(safeHref) } },
                        ),
                    ) { append(piece) }
                } else {
                    append(piece)
                }
            }
        }
    }

    val extracted = remember(content) {
        val imgs = mutableListOf<String>()
        val seenImg = HashSet<String>()
        val yts = mutableListOf<YouTubeEmbedInfo>()
        val seenYt = HashSet<String>()
        val shorts = mutableListOf<ShortMediaMatch>()
        val seenShort = HashSet<String>()
        for (m in READER_URL_RE.findAll(content)) {
            val raw = m.value.trimEnd('.', ',', ';', ':', '!', '?', ')', '】', '」', '）', '。', '，', '、')
            val shortM = ShortMediaLink.parse(raw)
            if (shortM != null) {
                if (shorts.size < 2 && seenShort.add(shortM.canonicalUrl)) shorts.add(shortM)
                continue
            }
            val yt = FeedDisplay.parseYouTubeEmbed(raw)
            if (yt != null) {
                if (yts.size < 2 && seenYt.add(yt.videoId)) yts.add(yt)
                continue
            }
            val img = FeedDisplay.resolveInlineImageUrl(raw)
            if (img != null) {
                val k = FeedDisplay.feedImageDedupeKey(img) ?: img
                if (imgs.size < 3 && seenImg.add(k)) imgs.add(img)
            }
        }
        Triple(imgs, yts, shorts)
    }

    SelectionContainer {
        Text(linked, fontSize = 13.5.sp, lineHeight = 19.sp, color = Theme.text)
    }

    val (imgs, yts, shorts) = extracted
    if ((showImages && imgs.isNotEmpty()) || yts.isNotEmpty()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (showImages) {
                for (img in imgs) {
                    val isSticker = FeedDisplay.isDcardStickerUrl(img)
                    FeedRemoteImage(
                        url = img,
                        contentDescription = if (isSticker) "View sticker" else "Comment image",
                        contentScale = if (isSticker) ContentScale.Fit else ContentScale.Crop,
                        allowProxy = allowImageProxy,
                        isSticker = isSticker,
                        modifier = if (isSticker) {
                            Modifier.widthIn(max = 120.dp).heightIn(max = 120.dp)
                        } else {
                            Modifier.widthIn(max = 160.dp).heightIn(max = 120.dp)
                        },
                        maxDim = 480,
                        showBrokenLink = false,
                        onClick = { onOpenImage(img) },
                    )
                }
            }
            for (yt in yts) {
                Text(
                    text = "▶ YouTube",
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Theme.alert,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Theme.alert.copy(alpha = 0.14f))
                        .clickable { runCatching { uriHandler.openUri(yt.watchUrl) } }
                        .padding(horizontal = 8.dp, vertical = 3.dp),
                )
            }
        }
    }
    for (sm in shorts) {
        ShortMediaLinkCard(
            match = sm,
            postCreatedAt = postCreatedAt,
            allowServerPreview = allowShortMediaPreview,
            onOpenImage = onOpenImage,
        )
    }
}

/** Shared AI comment summary card for both PTT and Dcard comments (with Refresh `force = true`). */
@Composable
internal fun FeedCommentSummaryBox(
    summary: PttCommentsSummaryResponse,
    summarizing: Boolean,
    onRefresh: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(Theme.surface)
            .border(1.dp, Theme.accent.copy(alpha = 0.35f), RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Comment summary", fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Theme.text)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    buildString {
                        append("${summary.commentCount} comments")
                        if (summary.cached) append(" · Cached")
                        append(" · AI ${summary.usage.used}/${summary.usage.limit}")
                    },
                    fontSize = 11.sp,
                    color = Theme.muted,
                )
                Text(
                    if (summarizing) "…" else "Refresh",
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.Medium,
                    color = if (summarizing) Theme.muted else Theme.accent,
                    modifier = Modifier.clickable(enabled = !summarizing, onClick = onRefresh),
                )
            }
        }
        FeedCommentSummaryText(summary)
    }
}

/**
 * In-post AI summary box rendered inside [FeedPostDetailPage], matching Web's `FeedPostAiSummary.tsx`:
 * - Reuses language-matched [dev.notesapp.core.FeedCardAi] cache entries instantly with 0 fetches
 * - Auto-summarizes on open when enabled for this board/source (`FeedDigest.shouldAutoSummarizePost`)
 * - Supports manual "Summarize post" trigger, "Cached" badge, and "Refresh post summary" (`force = true`)
 * - Fail-closed on encrypted, withheld, view-only, or Cloud AI disabled spaces
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedPostAiSummary(
    card: Card,
    cloudAiAllowed: Boolean,
    spaceSummaryLang: String? = null,
    manualTriggerSeq: Int = 0,
    onStatusChange: (hasSummary: Boolean, summarizing: Boolean) -> Unit = { _, _ -> },
) {
    val model = LocalModel.current
    val accountId = model.accountId
    val scope = rememberCoroutineScope()
    val autoSummarizePrefs = rememberFeedAutoSummarizePrefs(cloudAiAllowed)
    val interactRev = FeedInteractionsStore.version
    val profileLang = autoSummarizePrefs?.lang?.takeIf { it.isNotBlank() }
        ?: FeedInteractionsStore.profileOf(accountId).lang.trim().takeIf { it.isNotBlank() }
    val resolvedLang = dev.notesapp.core.FeedDigest.resolveFeedCardSummaryLang(
        spaceSummaryLang = spaceSummaryLang,
        profileLang = profileLang,
        deviceLang = FeedAutoSummarizeCache.canonicalDeviceLang(),
        card = card,
    )

    fun lookupCachedAi(): dev.notesapp.core.FeedCardAi? {
        val fromAuto = FeedAutoSummarizeCache.getCachedCardAi(accountId, card.id, resolvedLang)
        val fromStore = FeedInteractionsStore.cardAiOf(accountId, card.id, resolvedLang)
        return when {
            fromAuto != null && fromAuto.detailSummary.isNotBlank() -> fromAuto
            fromStore != null && fromStore.detailSummary.isNotBlank() -> fromStore
            else -> fromAuto ?: fromStore
        }
    }

    var ai by remember(card.id, accountId) {
        mutableStateOf(if (cloudAiAllowed) lookupCachedAi() else null)
    }
    var cached by remember(card.id, accountId) {
        mutableStateOf(cloudAiAllowed && lookupCachedAi() != null)
    }
    var summarizing by remember(card.id, accountId) { mutableStateOf(false) }
    var error by remember(card.id, accountId) { mutableStateOf<String?>(null) }
    var reqSeq by remember(card.id, accountId) { mutableIntStateOf(0) }
    var autoSummarizedFor by remember(card.id, accountId) { mutableStateOf<String?>(null) }
    var lastHandledManualSeq by remember(card.id, accountId) { mutableIntStateOf(0) }

    // Hydrate cleanly when per-space SWR cache populates asynchronously or when AI language/permission changes.
    LaunchedEffect(cloudAiAllowed, interactRev, resolvedLang, accountId, card.id) {
        if (!cloudAiAllowed) return@LaunchedEffect
        val current = ai
        val langMismatch = current != null &&
            !resolvedLang.isNullOrBlank() &&
            current.lang.isNotBlank() &&
            !dev.notesapp.core.TranslationCore.sameLanguageCode(current.lang, resolvedLang)
        val hit = lookupCachedAi()
        if (langMismatch) {
            ai = hit
            cached = hit != null
            if (hit == null) autoSummarizedFor = null
        } else if (hit != null && (current == null || (current.detailSummary.isBlank() && hit.detailSummary.isNotBlank()))) {
            ai = hit
            cached = true
        }
    }

    val bodyLength = remember(card.id, card.updatedAt) {
        Doc.plainText(card.content).trim().length
    }

    // Drop stale-language cached summaries when the user changes AI language in settings.
    LaunchedEffect(resolvedLang, ai?.lang, accountId, card.id) {
        val current = ai ?: return@LaunchedEffect
        if (!resolvedLang.isNullOrBlank() && current.lang.isNotBlank() &&
            !dev.notesapp.core.TranslationCore.sameLanguageCode(current.lang, resolvedLang)
        ) {
            val match = lookupCachedAi()
            ai = match
            cached = match != null
            if (match == null) autoSummarizedFor = null
        }
    }

    // Clear summary state immediately if privacy/viewOnly/Cloud AI state flips to disallowed.
    LaunchedEffect(cloudAiAllowed) {
        if (!cloudAiAllowed) {
            reqSeq++
            ai = null
            cached = false
            summarizing = false
            error = null
        }
    }

    LaunchedEffect(card.id, ai?.summary, summarizing) {
        onStatusChange(!ai?.summary.isNullOrBlank(), summarizing)
    }

    fun runSummarize(force: Boolean) {
        if (!cloudAiAllowed || summarizing) return
        val targetCardId = card.id
        val targetVaultId = card.vaultId
        val targetAccountId = accountId
        val targetLang = resolvedLang
        val seq = ++reqSeq
        autoSummarizedFor = targetCardId
        summarizing = true
        error = null
        scope.launch {
            try {
                val res = model.api.enrichFeedDigest(
                    cardIds = listOf(targetCardId),
                    vaultId = targetVaultId,
                    lang = targetLang,
                    maxItems = 1,
                    force = force,
                )
                // Locked while it was being written: nothing of it is kept.
                if (seq != reqSeq || model.accountId != targetAccountId || !model.mayUseFeedAi(targetVaultId)) return@launch
                val match = res.enriched.firstOrNull { it.cardId == targetCardId }
                if (match != null && match.summary.isNotBlank()) {
                    ai = match
                    cached = res.cacheHits > 0 && res.freshCount == 0
                    FeedAutoSummarizeCache.putCachedCardAiBatch(targetAccountId, listOf(match))
                    FeedInteractionsStore.putCardAiBatch(targetAccountId, listOf(match))
                } else {
                    error = "Could not generate a summary for this post."
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (seq == reqSeq && model.accountId == targetAccountId) {
                    error = PttFeeds.friendlyError(e, "Could not summarize this post.")
                }
            } finally {
                if (seq == reqSeq && model.accountId == targetAccountId) {
                    summarizing = false
                }
            }
        }
    }

    LaunchedEffect(manualTriggerSeq, card.id) {
        if (manualTriggerSeq > lastHandledManualSeq) {
            lastHandledManualSeq = manualTriggerSeq
            runSummarize(force = false)
        }
    }

    LaunchedEffect(cloudAiAllowed, autoSummarizePrefs, card.id, bodyLength, ai?.summary) {
        if (!cloudAiAllowed || summarizing || !ai?.summary.isNullOrBlank() || autoSummarizedFor == card.id) {
            return@LaunchedEffect
        }
        if (dev.notesapp.core.FeedDigest.shouldAutoSummarizePost(
                autoSummarizePrefs?.autoSummarizePosts == true,
                autoSummarizePrefs?.autoSummarizePostSources,
                card.feed,
                bodyLength,
            )
        ) {
            runSummarize(force = false)
        }
    }

    if (!cloudAiAllowed) return
    val currentAi = ai
    val hasSummary = currentAi != null && currentAi.summary.isNotBlank()
    if (!hasSummary && !summarizing && error == null) return

    if (summarizing && !hasSummary) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(Theme.sunken)
                .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                .padding(horizontal = 12.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.AutoAwesome, null, Modifier.size(15.dp), tint = Theme.accent)
            Text("Summarizing post…", fontSize = 13.sp, color = Theme.muted)
        }
        return
    }

    if (error != null && !hasSummary) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(Theme.sunken)
                .border(1.dp, Theme.alert.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
                .padding(horizontal = 12.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(error!!, Modifier.weight(1f), fontSize = 12.5.sp, color = Theme.alert)
            TextButton(onClick = { runSummarize(force = false) }) { Text("Retry") }
        }
        return
    }

    if (!hasSummary) return

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.surface)
            .border(1.dp, Theme.accent.copy(alpha = 0.35f), RoundedCornerShape(10.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Outlined.AutoAwesome, null, Modifier.size(15.dp), tint = Theme.accent)
                Text("AI post summary", fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Theme.text)
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (cached) {
                    Text(
                        "Cached",
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.Medium,
                        color = Theme.muted,
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(Theme.sunken)
                            .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
                            .padding(horizontal = 6.dp, vertical = 1.dp),
                    )
                }
                Text(
                    text = if (summarizing) "Refreshing…" else "Refresh",
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    color = if (summarizing) Theme.muted else Theme.accent,
                    modifier = Modifier
                        .semantics { contentDescription = "Refresh post summary" }
                        .clickable(enabled = !summarizing) { runSummarize(force = true) },
                )
            }
        }
        SelectionContainer {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(currentAi!!.summary, fontSize = 13.5.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                val detail = currentAi.detailSummary.trim()
                if (detail.isNotEmpty()) {
                    HorizontalDivider(color = Theme.line.copy(alpha = 0.7f))
                    Text(detail, fontSize = 13.sp, lineHeight = 19.sp, color = Theme.text)
                }
            }
        }
        if (currentAi!!.labels.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                for (lbl in currentAi.labels.take(4)) {
                    Text(
                        "#$lbl",
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.Medium,
                        color = Theme.accent,
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(Theme.accentSoft)
                            .padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }
            }
        }
        error?.let { Text(it, fontSize = 12.sp, color = Theme.alert) }
    }
}
